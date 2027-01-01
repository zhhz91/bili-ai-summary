/**
 * 学习模式「课程总结」的结构化数据模型与容错解析。
 *
 * 本模块不依赖任何官方数据接口：内容由当前配置的 AI 模型按官方同款模板生成，
 * 这里只负责把模型返回的 JSON 解析成可渲染、可点击跳转的安全结构。
 */

export interface CourseNoteTimeRange {
  start: string;
  end: string;
  startSeconds: number;
  endSeconds: number;
}

export interface CourseNoteAnnotation {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CourseNoteTextChild {
  type: 'text';
  text: string;
  bold?: boolean;
}

export interface CourseNoteMathChild {
  type: 'inline_math' | 'display_math';
  latex: string;
}

export interface CourseNoteTimeChild {
  type: 'time';
  text: string;
  seconds: number;
}

export type CourseNoteChild = CourseNoteTextChild | CourseNoteMathChild | CourseNoteTimeChild;

export interface CourseNoteVideoFrameBlock {
  type: 'video_frame';
  src?: string;
  alt?: string;
  annotations: CourseNoteAnnotation[];
  timestampMs?: number;
  /** 本地画面来源清晰度标记：storyboard=雪碧图即时预览帧；hd=播放器原画高清截帧。 */
  frameQuality?: 'storyboard' | 'hd';
}

export interface CourseNoteParagraphBlock {
  type: 'paragraph';
  children: CourseNoteChild[];
}

export interface CourseNoteBoardBlock {
  type: 'board';
  id: string;
  label: string;
  variant?: string;
  lineAligns?: Array<'left' | 'center' | 'right' | null>;
  lines: CourseNoteChild[][];
}

export type CourseNoteBlock = CourseNoteVideoFrameBlock | CourseNoteParagraphBlock | CourseNoteBoardBlock;

export interface CourseNoteSection {
  title: string;
  time?: CourseNoteTimeRange;
  blocks: CourseNoteBlock[];
  level: number;
  /** 本地状态：是否已加入跨视频复习卡/知识库（仅本地持久化保留，AI 原始输出会被剥离）。 */
  addedToReviewCards?: boolean;
}

export interface CourseNote {
  title: string;
  bvid: string;
  cid: number;
  sections: CourseNoteSection[];
  savedAt?: string;
  isSaved?: boolean;
}

export interface NormalizeCourseNoteOptions {
  /** 仅在读取用户本地保存的历史/缓存 JSON 时设为 true；解析原始 AI 回复时默认为 false，严格丢弃模型伪造的收藏状态。 */
  preserveLocalMeta?: boolean;
}

export type CourseNoteReplyResult =
  | { ok: true; note: CourseNote }
  | { ok: false; reason: 'not-json' | 'invalid-format' };

const ALLOWED_IMAGE_DATA_URL_REGEX =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

const NON_TIMELINE_APPENDIX_TITLE_REGEX = /评论区勘误|课代表补充|画面文字核对|受限预览/;
const APPENDIX_SECTION_TITLE_REGEX = /评论区勘误|课代表补充|广告\s*\/\s*恰饭|画面文字核对|受限预览/;

/**
 * 判断章节是否属于「非正片时间线」附录（评论区勘误、课代表补充、本地 OCR 核对、受限预览）。
 * 这类章节不对应视频播放的连续时段，不应参与跟随播放定位、进度条章节点或显示 00:00 起点。
 */
export function isNonTimelineAppendixSection(section: Pick<CourseNoteSection, 'title'>): boolean {
  return NON_TIMELINE_APPENDIX_TITLE_REGEX.test(section.title);
}

/**
 * 判断章节时间标签是否应当对外展示（大纲、章节标题栏、导出与复习卡时间戳）。
 * 对于历史缓存中遗留的非时间线附录 00:00 时间范围（如「评论区勘误 / 课代表补充」被模型误标为 00:00~整片末尾），
 * 隐藏该误导性时间戳；若用户后续手动编辑设置了非零起点则保留展示。
 */
export function shouldDisplayCourseNoteSectionTime(
  section: Pick<CourseNoteSection, 'title' | 'time'>
): boolean {
  if (!section.time) return false;
  if (isNonTimelineAppendixSection(section) && section.time.startSeconds === 0) {
    return false;
  }
  return true;
}

/**
 * 计算播放器当前秒数应高亮/跟随的课程总结章节索引。
 * 规则：
 * 1. 彻底排除非正片时间线附录（评论区勘误、课代表补充、画面文字核对、受限预览）；
 * 2. 排除零长度区间（endSeconds <= startSeconds）；
 * 3. 若存在正片教学章节覆盖 currentTime，优先在教学章节中选取（避免「广告 / 恰饭」误标整片时抢焦点）；
 * 4. 多章节重叠时依次按「区间更窄 → 层级更深（二级子节优先）→ 索引更靠前」决出唯一结果，
 *    避免末尾模型误标 00:00~整片末尾 的章节劫持跟随播放。
 */
export function findActiveCourseNoteSectionIndex(
  sections: ReadonlyArray<Pick<CourseNoteSection, 'title' | 'level' | 'time'>>,
  currentTime: number
): number {
  if (!Number.isFinite(currentTime) || currentTime < 0 || sections.length === 0) {
    return -1;
  }

  const teaching: number[] = [];
  const timelineAppendix: number[] = [];

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (isNonTimelineAppendixSection(section)) continue;
    const t = section.time;
    if (!t || !Number.isFinite(t.startSeconds) || !Number.isFinite(t.endSeconds)) continue;
    if (t.endSeconds <= t.startSeconds) continue;
    if (currentTime < t.startSeconds || currentTime >= t.endSeconds) continue;

    if (APPENDIX_SECTION_TITLE_REGEX.test(section.title)) {
      timelineAppendix.push(i);
    } else {
      teaching.push(i);
    }
  }

  const candidates = teaching.length > 0 ? teaching : timelineAppendix;
  if (candidates.length === 0) return -1;

  candidates.sort((a, b) => {
    const sa = sections[a];
    const sb = sections[b];
    const spanA = sa.time!.endSeconds - sa.time!.startSeconds;
    const spanB = sb.time!.endSeconds - sb.time!.startSeconds;
    if (spanA !== spanB) return spanA - spanB;
    if (sa.level !== sb.level) return sb.level - sa.level;
    return a - b;
  });

  return candidates[0];
}

const ALLOWED_IMAGE_HOST_SUFFIXES = [
  'hdslb.com',
  'bilibili.com',
  'bilivideo.com',
  'bilivideo.cn'
];

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function isAllowedImageHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return ALLOWED_IMAGE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * 严格校验 video_frame.src：
 * 仅允许安全位图 data:image/(png|jpeg|webp|gif);base64 或 B 站官方图片 HTTPS 域名；
 * 拒绝任意第三方外链、http 明文、javascript: 与 SVG data URI，防止跟踪像素或隐私泄漏。
 */
export function sanitizeCourseNoteImageSrc(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.toLowerCase().startsWith('data:')) {
    return ALLOWED_IMAGE_DATA_URL_REGEX.test(trimmed) ? trimmed : undefined;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return undefined;
    if (!isAllowedImageHostname(parsed.hostname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** 把 "mm:ss" / "h:mm:ss" 解析成秒；非法返回 null。 */
export function parseCourseNoteTimeToSeconds(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  if (mm >= 60 || ss >= 60) return null;
  const total = h * 3600 + mm * 60 + ss;
  return Number.isFinite(total) && total >= 0 && total <= 86400 ? total : null;
}

export function formatCourseNoteTime(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clampPercent(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

function normalizeTime(raw: unknown): CourseNoteTimeRange | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;
  const startSeconds =
    typeof r.startSeconds === 'number' && Number.isFinite(r.startSeconds)
      ? Math.max(0, Math.floor(r.startSeconds))
      : parseCourseNoteTimeToSeconds(r.start);
  const endSeconds =
    typeof r.endSeconds === 'number' && Number.isFinite(r.endSeconds)
      ? Math.max(0, Math.floor(r.endSeconds))
      : parseCourseNoteTimeToSeconds(r.end);
  if (startSeconds === null || endSeconds === null) return undefined;
  if (endSeconds < startSeconds) return undefined;
  const start = asString(r.start).trim() || formatCourseNoteTime(startSeconds);
  const end = asString(r.end).trim() || formatCourseNoteTime(endSeconds);
  return { start, end, startSeconds, endSeconds };
}

function parseAnnotations(raw: unknown): CourseNoteAnnotation[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 24).flatMap((item, i) => {
    const a = asRecord(item);
    if (!a) return [];
    return [
      {
        id: asString(a.id) || String(i + 1),
        x: clampPercent(numberOr(a.x, 0)),
        y: clampPercent(numberOr(a.y, 0)),
        w: clampPercent(numberOr(a.w, 0)),
        h: clampPercent(numberOr(a.h, 0))
      }
    ];
  });
}

function parseChild(raw: unknown): CourseNoteChild | null {
  const c = asRecord(raw);
  if (!c) return null;
  const type = asString(c.type);
  if (type === 'text') {
    const text = asString(c.text);
    if (!text) return null;
    return { type: 'text', text, ...(c.bold === true ? { bold: true } : {}) };
  }
  if (type === 'inline_math' || type === 'display_math') {
    const latex = asString(c.latex);
    if (!latex) return null;
    return { type, latex };
  }
  if (type === 'time') {
    const seconds =
      typeof c.seconds === 'number' && Number.isFinite(c.seconds)
        ? Math.max(0, Math.floor(c.seconds))
        : parseCourseNoteTimeToSeconds(c.text);
    if (seconds === null) return null;
    return { type: 'time', text: asString(c.text) || formatCourseNoteTime(seconds), seconds };
  }
  return null;
}

function parseChildren(raw: unknown): CourseNoteChild[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 200).flatMap((item) => {
    const c = parseChild(item);
    return c ? [c] : [];
  });
}

function parseLineAligns(raw: unknown, count: number): Array<'left' | 'center' | 'right' | null> | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out = Array.from({ length: count }, (_, i) => {
    const v = raw[i];
    return v === 'left' || v === 'center' || v === 'right' ? v : null;
  });
  return out;
}

function parseBlock(raw: unknown, blockIndex: number): CourseNoteBlock | null {
  const b = asRecord(raw);
  if (!b) return null;
  const type = asString(b.type);

  if (type === 'video_frame') {
    const safeSrc = sanitizeCourseNoteImageSrc(b.src);
    const timestampMs =
      typeof b.timestampMs === 'number' && Number.isFinite(b.timestampMs)
        ? Math.max(0, Math.round(b.timestampMs))
        : undefined;
    const frameQuality =
      safeSrc && (b.frameQuality === 'storyboard' || b.frameQuality === 'hd')
        ? b.frameQuality
        : undefined;
    return {
      type: 'video_frame',
      ...(safeSrc ? { src: safeSrc } : {}),
      alt: asString(b.alt) || '视频截图',
      annotations: parseAnnotations(b.annotations),
      ...(timestampMs !== undefined ? { timestampMs } : {}),
      ...(frameQuality ? { frameQuality } : {})
    };
  }

  if (type === 'board') {
    const rawLines = Array.isArray(b.lines) ? b.lines : [];
    const lines = rawLines.slice(0, 80).map((line) =>
      Array.isArray(line) ? parseChildren(line) : parseChildren([{ type: 'text', text: asString(line) }])
    );
    const lineAligns = parseLineAligns(b.lineAligns, lines.length);
    return {
      type: 'board',
      id: asString(b.id) || `board-${blockIndex}`,
      label: asString(b.label) || '板书',
      ...(typeof b.variant === 'string' ? { variant: b.variant } : {}),
      ...(lineAligns ? { lineAligns } : {}),
      lines
    };
  }

  // 缺省按段落处理，便于模型偶发的类型省略。
  const children = parseChildren(b.children ?? b.text);
  if (!children.length) return null;
  return { type: 'paragraph', children };
}

function parseSection(
  raw: unknown,
  index: number,
  preserveLocalMeta = false
): CourseNoteSection | null {
  const s = asRecord(raw);
  if (!s) return null;
  const blocksRaw = Array.isArray(s.blocks) ? s.blocks : [];
  const blocks = blocksRaw.slice(0, 60).flatMap((b, i) => {
    const parsed = parseBlock(b, i);
    return parsed ? [parsed] : [];
  });
  const level =
    typeof s.level === 'number' && Number.isFinite(s.level)
      ? Math.max(1, Math.min(3, Math.round(s.level)))
      : 1;
  const title = asString(s.title).trim() || `第 ${index + 1} 节`;
  const time =
    !preserveLocalMeta && NON_TIMELINE_APPENDIX_TITLE_REGEX.test(title)
      ? undefined
      : normalizeTime(s.time);
  return {
    title,
    ...(time ? { time } : {}),
    blocks,
    level,
    ...(preserveLocalMeta && s.addedToReviewCards === true ? { addedToReviewCards: true } : {})
  };
}

/**
 * 保守校验并归一化一份 AI 生成（或结构化）的课程总结；不合法返回 null。
 * 注意：默认（preserveLocalMeta=false）不采信模型原始输出中的 isSaved / savedAt / addedToReviewCards，
 * 避免模型伪造「已保存至收藏夹」状态；仅在读取用户本地已保存历史时显式开启 preserveLocalMeta。
 */
export function normalizeCourseNote(
  raw: unknown,
  expected?: { bvid?: string; cid?: number },
  options?: NormalizeCourseNoteOptions
): CourseNote | null {
  const r = asRecord(raw);
  if (!r) return null;
  const preserveLocalMeta = options?.preserveLocalMeta === true;
  const sectionsRaw = Array.isArray(r.sections) ? r.sections : [];
  const sections = sectionsRaw.slice(0, 40).flatMap((s, i) => {
    const parsed = parseSection(s, i, preserveLocalMeta);
    return parsed ? [parsed] : [];
  });
  if (!sections.length) return null;
  const title = asString(r.title).trim() || '课程总结';
  const savedAt = preserveLocalMeta ? asString(r.savedAt).trim().slice(0, 32) : '';
  const isSaved = preserveLocalMeta && r.isSaved === true;
  return {
    title,
    bvid: expected?.bvid ?? asString(r.bvid),
    cid: expected?.cid ?? numberOr(r.cid, 0),
    sections,
    ...(isSaved ? { isSaved: true } : {}),
    ...(isSaved && savedAt ? { savedAt } : {})
  };
}

/** 从模型回复文本里取出 JSON（允许 ```json 代码围栏或前后少量说明文字）并解析。 */
export function parseCourseNoteReply(
  text: string,
  expected?: { bvid?: string; cid?: number },
  options?: NormalizeCourseNoteOptions
): CourseNoteReplyResult {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'not-json' };

  const candidates: string[] = [];
  // 优先提取 ```json ... ``` 或 ``` ... ``` 代码围栏内部，避免围栏外说明文字含花括号干扰截取
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const inner = fenceMatch[1].trim();
    if (inner) candidates.push(inner);
  }
  candidates.push(trimmed);

  let parsedAnyJson = false;
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end < start) continue;
    try {
      const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
      parsedAnyJson = true;
      const note = normalizeCourseNote(parsed, expected, options);
      if (note) {
        return { ok: true, note };
      }
    } catch {
      // 尝试下一个候选块
    }
  }

  return { ok: false, reason: parsedAnyJson ? 'invalid-format' : 'not-json' };
}

/**
 * 判断一段持久化历史文本是否属于 v0.3.6 之前保存的旧版纯 Markdown 课堂笔记。
 * 仅在历史回看场景用于向后兼容，避免把半截损坏 JSON 当成正常正文展示。
 */
export function isLegacyMarkdownClassroomNote(text: string): boolean {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || /^```(?:json)?\s*[\[{]/i.test(trimmed)) {
    return false;
  }
  return /^#{1,4}\s+\S/m.test(trimmed);
}

function renderChildToMarkdown(child: CourseNoteChild): string {
  if (child.type === 'text') {
    return child.bold ? `**${child.text}**` : child.text;
  }
  if (child.type === 'inline_math') {
    return `$${child.latex}$`;
  }
  if (child.type === 'display_math') {
    return `$$${child.latex}$$`;
  }
  if (child.type === 'time') {
    return `[${child.text || formatCourseNoteTime(child.seconds)}]`;
  }
  return '';
}

function renderChildrenToMarkdown(children: CourseNoteChild[]): string {
  return children.map(renderChildToMarkdown).join('').trim();
}

/**
 * 将结构化 CourseNote 转换为标准 Markdown，供思维导图、延伸追问、复制、导出 .md 与分享海报复用。
 */
export function courseNoteToMarkdown(
  note: CourseNote,
  options?: { includeFrameImages?: boolean }
): string {
  const includeFrameImages = options?.includeFrameImages === true;
  const parts: string[] = [];
  if (note.title.trim()) {
    parts.push(`# ${note.title.trim()}`);
  }

  for (const section of note.sections) {
    const hashes = section.level >= 2 ? '###' : '##';
    const timeSuffix =
      shouldDisplayCourseNoteSectionTime(section) && section.time
        ? ` [${section.time.start}-${section.time.end}]`
        : '';
    parts.push(`${hashes} ${section.title}${timeSuffix}`);

    for (const block of section.blocks) {
      if (block.type === 'paragraph') {
        const line = renderChildrenToMarkdown(block.children);
        if (line) parts.push(`- ${line}`);
      } else if (block.type === 'board') {
        const boardLines = block.lines
          .map((line) => renderChildrenToMarkdown(line))
          .filter(Boolean);
        if (boardLines.length > 0) {
          parts.push(`> **${block.label}**\n${boardLines.map((l) => `> ${l}`).join('\n')}`);
        }
      } else if (block.type === 'video_frame') {
        const safeSrc = sanitizeCourseNoteImageSrc(block.src);
        const clock =
          typeof block.timestampMs === 'number'
            ? formatCourseNoteTime(Math.round(block.timestampMs / 1000))
            : '';
        const label = block.alt || '视频截图';
        if (includeFrameImages && safeSrc) {
          parts.push(
            `${clock ? `- [${clock}] ${label}\n\n` : ''}![${label}](${safeSrc})`
          );
        } else if (clock) {
          parts.push(`- [${clock}] 画面参考：${label}`);
        }
      }
    }
  }

  return parts.join('\n\n').trim();
}

// ==================== 课程总结本地编辑与状态变更纯函数 ====================

const MAX_COURSE_SECTIONS = 40;
const MAX_COURSE_BLOCKS_PER_SECTION = 60;

export function cloneCourseNote(note: CourseNote): CourseNote {
  return JSON.parse(JSON.stringify(note)) as CourseNote;
}

/** 解析用户输入的时间范围（支持 "01:20-03:05" / "01:20~03:05" / "1:02:00 - 1:05:30"）；非法返回 null。 */
export function parseTimeRangeInput(raw: string): CourseNoteTimeRange | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s*[-~～–—]\s*/);
  if (parts.length !== 2) return null;
  const startSeconds = parseCourseNoteTimeToSeconds(parts[0]);
  const endSeconds = parseCourseNoteTimeToSeconds(parts[1]);
  if (startSeconds === null || endSeconds === null || endSeconds < startSeconds) {
    return null;
  }
  return {
    start: formatCourseNoteTime(startSeconds),
    end: formatCourseNoteTime(endSeconds),
    startSeconds,
    endSeconds
  };
}

/** 将结构化行内节点反序列化为可编辑文本（与 parseUserParagraphChildren 互逆）。 */
export function serializeCourseNoteChildren(children: CourseNoteChild[]): string {
  return children
    .map((child) => {
      if (child.type === 'text') {
        if (!child.text) return '';
        return child.bold ? `**${child.text}**` : child.text;
      }
      if (child.type === 'display_math') {
        return `$$${child.latex}$$`;
      }
      if (child.type === 'inline_math') {
        return `$${child.latex}$`;
      }
      if (child.type === 'time') {
        const clock =
          parseCourseNoteTimeToSeconds(child.text) !== null
            ? child.text.trim()
            : formatCourseNoteTime(child.seconds);
        return `[${clock}]`;
      }
      return '';
    })
    .join('');
}

/** 解析用户输入的笔记文本为结构化段落（支持 **加粗**、$$块级公式$$、$行内公式$ 与 [MM:SS] 时间点）。 */
export function parseUserParagraphChildren(raw: string): CourseNoteChild[] {
  const text = raw.trim();
  if (!text) return [];
  const children: CourseNoteChild[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|\$\$[\s\S]+?\$\$|\$[^$\n]+\$|\[(?:(?:\d+:)?\d{1,2}:\d{2})\])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      children.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      const inner = token.slice(2, -2);
      if (inner.includes('$')) {
        const subRegex = /(\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/g;
        let subLast = 0;
        let subMatch: RegExpExecArray | null;
        while ((subMatch = subRegex.exec(inner)) !== null) {
          if (subMatch.index > subLast) {
            children.push({ type: 'text', text: inner.slice(subLast, subMatch.index), bold: true });
          }
          const mTok = subMatch[0];
          const isDisplay = mTok.startsWith('$$') && mTok.endsWith('$$');
          const latex = (isDisplay ? mTok.slice(2, -2) : mTok.slice(1, -1)).trim();
          if (latex) children.push({ type: isDisplay ? 'display_math' : 'inline_math', latex });
          subLast = subMatch.index + mTok.length;
        }
        if (subLast < inner.length) {
          children.push({ type: 'text', text: inner.slice(subLast), bold: true });
        }
      } else if (inner) {
        children.push({ type: 'text', text: inner, bold: true });
      }
    } else if (token.startsWith('$$') && token.endsWith('$$')) {
      const latex = token.slice(2, -2).trim();
      if (latex) children.push({ type: 'display_math', latex });
    } else if (token.startsWith('$') && token.endsWith('$')) {
      const latex = token.slice(1, -1).trim();
      if (latex) children.push({ type: 'inline_math', latex });
    } else if (token.startsWith('[') && token.endsWith(']')) {
      const clock = token.slice(1, -1);
      const seconds = parseCourseNoteTimeToSeconds(clock);
      if (seconds !== null) {
        children.push({ type: 'time', text: clock, seconds });
      } else {
        children.push({ type: 'text', text: token });
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    children.push({ type: 'text', text: text.slice(lastIndex) });
  }
  return children;
}

/** 在指定章节后新建一个二级子章节（对标官方 addSubsection）；超过章节上限时返回 null。 */
export function addCourseNoteSubsection(
  note: CourseNote,
  afterSectionIndex: number,
  initialTitle = '新建子章节'
): { note: CourseNote; insertedIndex: number } | null {
  if (note.sections.length >= MAX_COURSE_SECTIONS) return null;
  const next = cloneCourseNote(note);
  const clampedAfter = Math.max(-1, Math.min(next.sections.length - 1, afterSectionIndex));
  const insertedIndex = clampedAfter + 1;
  next.sections.splice(insertedIndex, 0, {
    title: initialTitle.trim() || '新建子章节',
    level: 2,
    blocks: []
  });
  return { note: next, insertedIndex };
}

/** 删除指定章节（对标官方 deleteSection）；为避免整份课程总结清空，至少保留 1 个章节，无法删除时返回 null。 */
export function deleteCourseNoteSection(note: CourseNote, sectionIndex: number): CourseNote | null {
  if (note.sections.length <= 1) return null;
  if (sectionIndex < 0 || sectionIndex >= note.sections.length) return null;
  const next = cloneCourseNote(note);
  next.sections.splice(sectionIndex, 1);
  return next;
}

export interface CourseNoteBlockEdit {
  blockIndex: number;
  /** 段落或板书（按换行分隔多行）的新文本；留空将删除该文字块。 */
  text?: string;
  /** 仅板书块有效：修改板书卡片标签（如「板书 1」）。 */
  label?: string;
  /** 为 true 时删除该文字/板书块（video_frame 高清截图始终原样保留不被误删）。 */
  deleted?: boolean;
}

/** 修改章节标题、层级、时间范围、现有正文/板书块，并可选追加一条手动笔记段落。 */
export function updateCourseNoteSection(
  note: CourseNote,
  sectionIndex: number,
  patch: {
    title?: string;
    level?: number;
    /** 传入 null 或空串时清除时间范围；传入合法范围串时更新；undefined 表示保持不变。 */
    timeText?: string | null;
    blockEdits?: CourseNoteBlockEdit[];
    appendParagraphText?: string;
  }
): { ok: true; note: CourseNote } | { ok: false; error: string } {
  if (sectionIndex < 0 || sectionIndex >= note.sections.length) {
    return { ok: false, error: '目标章节不存在。' };
  }
  const next = cloneCourseNote(note);
  const target = next.sections[sectionIndex];
  if (patch.title !== undefined) {
    const cleanTitle = patch.title.trim();
    if (!cleanTitle) return { ok: false, error: '章节标题不能为空。' };
    target.title = cleanTitle;
  }
  if (patch.level !== undefined && Number.isFinite(patch.level)) {
    target.level = Math.max(1, Math.min(3, Math.round(patch.level)));
  }
  if (patch.timeText !== undefined) {
    if (patch.timeText === null || !patch.timeText.trim()) {
      delete target.time;
    } else {
      const parsedTime = parseTimeRangeInput(patch.timeText);
      if (!parsedTime) {
        return { ok: false, error: '时间范围格式无效，请填写如 01:20-03:05（结束时间不得早于开始时间）。' };
      }
      target.time = parsedTime;
    }
  }
  if (Array.isArray(patch.blockEdits) && patch.blockEdits.length > 0) {
    const editsByIndex = new Map<number, CourseNoteBlockEdit>();
    for (const edit of patch.blockEdits) {
      if (Number.isInteger(edit.blockIndex) && edit.blockIndex >= 0) {
        editsByIndex.set(edit.blockIndex, edit);
      }
    }
    const nextBlocks: CourseNoteBlock[] = [];
    target.blocks.forEach((block, bIdx) => {
      // 高清板书截图与标注框始终原样保留，防止编辑文字时误删图片
      if (block.type === 'video_frame') {
        nextBlocks.push(block);
        return;
      }
      const edit = editsByIndex.get(bIdx);
      if (!edit) {
        nextBlocks.push(block);
        return;
      }
      if (edit.deleted) return;

      if (block.type === 'paragraph') {
        if (edit.text === undefined) {
          nextBlocks.push(block);
          return;
        }
        const children = parseUserParagraphChildren(edit.text);
        if (children.length > 0) {
          nextBlocks.push({ type: 'paragraph', children });
        }
        return;
      }

      // block.type === 'board'
      const nextLabel = edit.label !== undefined ? edit.label.trim() || block.label : block.label;
      if (edit.text === undefined) {
        nextBlocks.push({ ...block, label: nextLabel });
        return;
      }
      const rawLines = edit.text.split(/\r?\n/);
      const parsedLines = rawLines
        .map((line) => parseUserParagraphChildren(line))
        .filter((lineChildren) => lineChildren.length > 0);
      if (parsedLines.length === 0) return;
      nextBlocks.push({
        ...block,
        label: nextLabel,
        lines: parsedLines,
        ...(block.lineAligns && block.lineAligns.length === parsedLines.length
          ? { lineAligns: block.lineAligns }
          : { lineAligns: undefined })
      });
    });
    target.blocks = nextBlocks;
  }
  if (patch.appendParagraphText && patch.appendParagraphText.trim()) {
    if (target.blocks.length >= MAX_COURSE_BLOCKS_PER_SECTION) {
      return { ok: false, error: `单节最多保留 ${MAX_COURSE_BLOCKS_PER_SECTION} 个内容块。` };
    }
    const children = parseUserParagraphChildren(patch.appendParagraphText);
    if (children.length > 0) {
      target.blocks.push({ type: 'paragraph', children });
    }
  }
  return { ok: true, note: next };
}

/** 将真实视频截帧写入指定 video_frame 块（blockIndex !== null）或在章节内新增一个 video_frame 块（blockIndex === null）。 */
export function setCourseNoteVideoFrame(
  note: CourseNote,
  sectionIndex: number,
  blockIndex: number | null,
  frame: { src: string; alt?: string; timestampMs?: number; frameQuality?: 'storyboard' | 'hd' }
): { ok: true; note: CourseNote } | { ok: false; error: string } {
  if (sectionIndex < 0 || sectionIndex >= note.sections.length) {
    return { ok: false, error: '目标章节不存在。' };
  }
  const safeSrc = sanitizeCourseNoteImageSrc(frame.src);
  if (!safeSrc) {
    return { ok: false, error: '截图格式不受支持或来源不安全。' };
  }
  const next = cloneCourseNote(note);
  const section = next.sections[sectionIndex];
  const timestampMs =
    typeof frame.timestampMs === 'number' && Number.isFinite(frame.timestampMs)
      ? Math.max(0, Math.round(frame.timestampMs))
      : undefined;

  if (blockIndex !== null) {
    const existing = section.blocks[blockIndex];
    if (!existing || existing.type !== 'video_frame') {
      return { ok: false, error: '目标视频截图块不存在。' };
    }
    existing.src = safeSrc;
    if (frame.alt?.trim()) existing.alt = frame.alt.trim();
    if (timestampMs !== undefined) existing.timestampMs = timestampMs;
    if (frame.frameQuality) existing.frameQuality = frame.frameQuality;
    return { ok: true, note: next };
  }

  if (section.blocks.length >= MAX_COURSE_BLOCKS_PER_SECTION) {
    return { ok: false, error: `单节最多保留 ${MAX_COURSE_BLOCKS_PER_SECTION} 个内容块。` };
  }
  section.blocks.push({
    type: 'video_frame',
    src: safeSrc,
    alt: frame.alt?.trim() || '视频截图',
    annotations: [],
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    ...(frame.frameQuality ? { frameQuality: frame.frameQuality } : {})
  });
  return { ok: true, note: next };
}

function getCourseBlockAnchorSeconds(block: CourseNoteBlock): number | null {
  if (block.type === 'video_frame') {
    return typeof block.timestampMs === 'number' && Number.isFinite(block.timestampMs)
      ? Math.max(0, block.timestampMs / 1000)
      : null;
  }
  if (block.type === 'paragraph') {
    for (const child of block.children) {
      if (child.type === 'time' && Number.isFinite(child.seconds)) {
        return Math.max(0, child.seconds);
      }
    }
  }
  return null;
}

/**
 * 将顶栏截图按钮（或暂存截图）按视频时间戳精准插入课程总结对应章节与上下文位置：
 * - 先匹配覆盖该秒数的最细粒度章节（优先非附录章节、二级子节、最窄时间区间）；
 * - 若处于区间空隙，取起始时间不晚于该秒数的最近章节；全无时间则回退到 fallbackSectionIndex 或首节；
 * - 节内按块时间顺序插在紧邻的 <= seconds 锚点之后（若该锚点后紧跟板书卡，则顺延至板书卡之后，不拆开锚点与板书）；
 * - 不覆盖已有自动板书截图，标记 frameQuality='hd'，确保后台离屏选帧不会覆写用户手动截图。
 */
export function insertCourseNoteVideoFrameByTimestamp(
  note: CourseNote,
  frame: { src: string; alt?: string; timestampMs: number; frameQuality?: 'storyboard' | 'hd' },
  opts?: { fallbackSectionIndex?: number }
):
  | { ok: true; note: CourseNote; sectionIndex: number; blockIndex: number; sectionTitle: string }
  | { ok: false; error: string } {
  if (!note.sections || note.sections.length === 0) {
    return { ok: false, error: '当前课程总结暂无可插入的章节。' };
  }
  const safeSrc = sanitizeCourseNoteImageSrc(frame.src);
  if (!safeSrc) {
    return { ok: false, error: '截图格式不受支持或来源不安全。' };
  }
  const timestampMs = Number.isFinite(frame.timestampMs) ? Math.max(0, Math.round(frame.timestampMs)) : 0;
  const seconds = timestampMs / 1000;

  // 1) 选择最佳目标章节
  let targetIdx = -1;
  const isAppendix = (sec: CourseNoteSection) => APPENDIX_SECTION_TITLE_REGEX.test(sec.title);

  const pickBest = (candidates: number[]): number => {
    if (candidates.length === 0) return -1;
    candidates.sort((a, b) => {
      const sa = note.sections[a];
      const sb = note.sections[b];
      if (sa.level !== sb.level) return sb.level - sa.level;
      const spanA = sa.time ? sa.time.endSeconds - sa.time.startSeconds : Number.POSITIVE_INFINITY;
      const spanB = sb.time ? sb.time.endSeconds - sb.time.startSeconds : Number.POSITIVE_INFINITY;
      if (spanA !== spanB) return spanA - spanB;
      return b - a;
    });
    return candidates[0];
  };

  const coveringTeaching: number[] = [];
  const coveringAny: number[] = [];
  note.sections.forEach((sec, idx) => {
    if (!sec.time) return;
    if (seconds >= sec.time.startSeconds && seconds <= sec.time.endSeconds) {
      coveringAny.push(idx);
      if (!isAppendix(sec)) coveringTeaching.push(idx);
    }
  });
  targetIdx = pickBest(coveringTeaching);
  if (targetIdx < 0) targetIdx = pickBest(coveringAny);

  if (targetIdx < 0) {
    let bestPastStart = -1;
    note.sections.forEach((sec, idx) => {
      if (!sec.time || isAppendix(sec)) return;
      if (sec.time.startSeconds <= seconds && sec.time.startSeconds >= bestPastStart) {
        bestPastStart = sec.time.startSeconds;
        targetIdx = idx;
      }
    });
  }

  if (targetIdx < 0) {
    let bestDist = Number.POSITIVE_INFINITY;
    note.sections.forEach((sec, idx) => {
      if (!sec.time) return;
      const dist = Math.min(Math.abs(seconds - sec.time.startSeconds), Math.abs(seconds - sec.time.endSeconds));
      if (dist < bestDist) {
        bestDist = dist;
        targetIdx = idx;
      }
    });
  }

  if (targetIdx < 0) {
    const fb = opts?.fallbackSectionIndex;
    targetIdx = typeof fb === 'number' && Number.isInteger(fb) && fb >= 0 && fb < note.sections.length ? fb : 0;
  }

  const next = cloneCourseNote(note);
  const section = next.sections[targetIdx];
  if (section.blocks.length >= MAX_COURSE_BLOCKS_PER_SECTION) {
    return { ok: false, error: `单节最多保留 ${MAX_COURSE_BLOCKS_PER_SECTION} 个内容块。` };
  }

  // 2) 节内定位最佳插入位置（保持时间顺序，不拆开锚点段与其紧邻板书）
  let hasAnyBlockTs = false;
  let lastMatchedAfter = -1;
  for (let i = 0; i < section.blocks.length; i++) {
    const blk = section.blocks[i];
    const blkSec = getCourseBlockAnchorSeconds(blk);
    if (blkSec === null) continue;
    hasAnyBlockTs = true;
    if (blkSec <= seconds + 0.5) {
      let insertAfter = i + 1;
      if (blk.type === 'paragraph' && section.blocks[i + 1]?.type === 'board') {
        insertAfter = i + 2;
      }
      if (insertAfter > lastMatchedAfter) {
        lastMatchedAfter = insertAfter;
      }
    }
  }

  const insertAt =
    lastMatchedAfter >= 0
      ? Math.min(lastMatchedAfter, section.blocks.length)
      : hasAnyBlockTs
        ? 0
        : section.blocks.length;

  section.blocks.splice(insertAt, 0, {
    type: 'video_frame',
    src: safeSrc,
    alt: frame.alt?.trim() || '手动截图',
    annotations: [],
    timestampMs,
    frameQuality: frame.frameQuality ?? 'hd'
  });

  return {
    ok: true,
    note: next,
    sectionIndex: targetIdx,
    blockIndex: insertAt,
    sectionTitle: section.title
  };
}

/** 清除已有截帧画面（默认保留带标注框的占位块，无标注框时可直接移除块）。 */
export function clearCourseNoteVideoFrame(
  note: CourseNote,
  sectionIndex: number,
  blockIndex: number
): CourseNote | null {
  if (sectionIndex < 0 || sectionIndex >= note.sections.length) return null;
  const next = cloneCourseNote(note);
  const section = next.sections[sectionIndex];
  const block = section.blocks[blockIndex];
  if (!block || block.type !== 'video_frame') return null;
  if (block.annotations.length > 0) {
    delete block.src;
    delete block.frameQuality;
  } else {
    section.blocks.splice(blockIndex, 1);
  }
  return next;
}

function collectSectionTimestamps(section: CourseNoteSection): Array<{ blockIndex: number; seconds: number }> {
  const range = section.time;
  const start = range?.startSeconds ?? 0;
  const end = range?.endSeconds ?? Number.POSITIVE_INFINITY;
  const out: Array<{ blockIndex: number; seconds: number }> = [];
  section.blocks.forEach((block, bi) => {
    if (block.type !== 'paragraph') return;
    for (const child of block.children) {
      if (child.type === 'time' && child.seconds >= start && child.seconds <= end) {
        if (child.seconds > 0 || end <= 6) {
          out.push({ blockIndex: bi, seconds: child.seconds });
        }
      }
    }
  });
  return out;
}

/**
 * 规划章节板书的「写完完成时刻」（而非开讲时刻）：
 * 老师讲课通常边讲边板书，板书在「本知识点讲解尾声 / 下一话题开始前 6 秒」才最完整且无遮挡。
 */
function pickOptimalFrameSecondsForSection(section: CourseNoteSection): {
  seconds: number;
  insertBeforeIndex: number;
  alt: string;
} | null {
  const range = section.time;
  if (!range || range.endSeconds <= range.startSeconds) return null;
  const start = range.startSeconds;
  const end = range.endSeconds;
  const span = end - start;
  const firstBoardIdx = section.blocks.findIndex((b) => b.type === 'board');
  const times = collectSectionTimestamps(section);

  // 决定插图位置：若本节有板书块，优先紧贴在板书块（及其紧邻锚点标题段）之前，避免图不对文
  let insertBeforeIndex = 0;
  let alt = section.title;
  if (firstBoardIdx >= 0) {
    const board = section.blocks[firstBoardIdx];
    if (board.type === 'board' && board.label.trim()) {
      alt = `${section.title} · ${board.label.trim()}`;
    }
    const prev = section.blocks[firstBoardIdx - 1];
    const prevIsAnchorPara =
      prev?.type === 'paragraph' &&
      prev.children.length > 0 &&
      prev.children[0].type === 'time' &&
      prev.children.length <= 4;
    insertBeforeIndex = prevIsAnchorPara ? Math.max(0, firstBoardIdx - 1) : firstBoardIdx;

    // 找该板书之后的下一个时间戳（下一小节/下一知识点开讲时刻），取其前 6 秒作为该板书完整写完时刻
    const afterBoardTime = times.find((t) => t.blockIndex > firstBoardIdx && t.seconds > start + 8);
    if (afterBoardTime) {
      return {
        seconds: Math.max(start + 4, Math.min(end, afterBoardTime.seconds - 6)),
        insertBeforeIndex,
        alt
      };
    }
    // 找紧邻板书的开讲时间，从开讲时间往节尾推到 78% 位置（保证板书已写完）
    const anchorTime = [...times]
      .reverse()
      .find((t) => t.blockIndex <= firstBoardIdx && t.seconds >= start);
    if (anchorTime && end - anchorTime.seconds >= 12) {
      const completed = Math.round(anchorTime.seconds + (end - anchorTime.seconds) * 0.78);
      return {
        seconds: Math.max(anchorTime.seconds + 4, Math.min(end - 2, completed)),
        insertBeforeIndex,
        alt
      };
    }
  }

  // 无板书但有多个段落时间戳时，取中后段（约 72% 处）
  if (times.length >= 2) {
    const picked = times[Math.min(times.length - 1, Math.floor(times.length * 0.72))];
    return { seconds: picked.seconds, insertBeforeIndex: 0, alt };
  }

  // 兜底取章节 80% 尾声位置（避开片头前 8 秒与最后几秒擦黑板）
  const tailOffset = Math.min(18, Math.max(2, Math.round(span * 0.18)));
  const fallbackSec = Math.max(start, end - tailOffset);
  const safeSec = start === 0 && end >= 14 ? Math.min(end - 2, Math.max(10, fallbackSec)) : fallbackSec;
  return { seconds: safeSec, insertBeforeIndex, alt };
}

export interface CourseNoteFrameWindow {
  key: string;
  sectionIndex: number;
  blockIndex: number;
  targetSec: number;
  windowStartSec: number;
  windowEndSec: number;
}

/**
 * 为课程总结中的所有 video_frame 计算互不越界的选帧搜索时间窗口：
 * - 单帧章节使用该章节 [start, end]（若该帧紧贴后半段板书，下界收缩至其锚点时间）；
 * - 多帧章节按帧在章节中的顺序与邻近时间点切分独立窗口，确保离屏高清评分选帧绝不串到其他黑板或下一章。
 */
export function computeCourseNoteFrameWindows(
  note: CourseNote,
  videoDurationSec?: number
): CourseNoteFrameWindow[] {
  const maxDur =
    typeof videoDurationSec === 'number' && Number.isFinite(videoDurationSec) && videoDurationSec > 0
      ? Math.floor(videoDurationSec)
      : undefined;
  const result: CourseNoteFrameWindow[] = [];

  note.sections.forEach((sec, si) => {
    const frameIndices: number[] = [];
    sec.blocks.forEach((blk, bi) => {
      if (blk.type === 'video_frame' && typeof blk.timestampMs === 'number') {
        frameIndices.push(bi);
      }
    });
    if (frameIndices.length === 0) return;

    const secStart = sec.time?.startSeconds ?? 0;
    const secEnd =
      sec.time?.endSeconds ??
      (maxDur !== undefined ? maxDur : Math.max(...frameIndices.map((bi) => {
        const b = sec.blocks[bi];
        return b.type === 'video_frame' && typeof b.timestampMs === 'number'
          ? Math.ceil(b.timestampMs / 1000) + 20
          : secStart + 30;
      })));
    const safeSecEnd = maxDur !== undefined ? Math.min(maxDur, Math.max(secStart, secEnd)) : Math.max(secStart, secEnd);
    const span = Math.max(0, safeSecEnd - secStart);

    frameIndices.forEach((bi, fi) => {
      const blk = sec.blocks[bi];
      if (blk.type !== 'video_frame' || typeof blk.timestampMs !== 'number') return;
      const targetSec = Math.max(0, Math.floor(blk.timestampMs / 1000));

      let wStart = secStart;
      let wEnd = safeSecEnd;

      if (frameIndices.length > 1 && span >= 16) {
        // 多图同章：结合相邻帧的 timestampMs 切分互不重叠的子窗口
        const prevBi = fi > 0 ? frameIndices[fi - 1] : -1;
        const nextBi = fi < frameIndices.length - 1 ? frameIndices[fi + 1] : -1;
        const prevBlk = prevBi >= 0 ? sec.blocks[prevBi] : null;
        const nextBlk = nextBi >= 0 ? sec.blocks[nextBi] : null;
        if (prevBlk?.type === 'video_frame' && typeof prevBlk.timestampMs === 'number') {
          const prevSec = Math.floor(prevBlk.timestampMs / 1000);
          if (prevSec < targetSec) {
            wStart = Math.max(wStart, Math.round((prevSec + targetSec) / 2));
          } else {
            wStart = Math.max(wStart, Math.round(secStart + (span * fi) / frameIndices.length));
          }
        }
        if (nextBlk?.type === 'video_frame' && typeof nextBlk.timestampMs === 'number') {
          const nextSec = Math.floor(nextBlk.timestampMs / 1000);
          if (nextSec > targetSec) {
            wEnd = Math.min(wEnd, Math.max(targetSec, nextSec - 5));
          } else {
            wEnd = Math.min(wEnd, Math.round(secStart + (span * (fi + 1)) / frameIndices.length));
          }
        }
      }

      if (wEnd < wStart) {
        wStart = Math.max(0, targetSec - 6);
        wEnd = maxDur !== undefined ? Math.min(maxDur, targetSec + 10) : targetSec + 10;
      }

      // 若目标时间戳本身超出章节范围，温和扩张窗口包容它，绝不强拉错位
      if (targetSec < wStart) wStart = targetSec;
      if (targetSec > wEnd) wEnd = maxDur !== undefined ? Math.min(maxDur, targetSec) : targetSec;

      result.push({
        key: `${si}:${bi}`,
        sectionIndex: si,
        blockIndex: bi,
        targetSec,
        windowStartSec: wStart,
        windowEndSec: wEnd
      });
    });
  });

  return result;
}

/**
 * 为缺乏 video_frame 的教学章节自动规划并插入视频画面帧槽位（对齐 B 站官方课程总结「图 → 锚点标题 → 板书」版式）。
 * - 若 AI 已经输出 video_frame，则完整保留不重复插入；
 * - 若章节含 board 块，自动把画面槽位紧贴插在对应板书正上方，并取该板书讲解尾声时刻；
 * - 自动跳过评论区勘误 / 恰饭提醒 / 无时间范围的附录章节；
 * - 最多自动补齐 maxAutoFrames 个画面槽位，供离屏高清直出与兜底雪碧图填充。
 */
export function ensureCourseNoteVideoFrames(note: CourseNote, maxAutoFrames = 16): CourseNote {
  let existingCount = 0;
  for (const s of note.sections) {
    for (const b of s.blocks) {
      if (b.type === 'video_frame') existingCount++;
    }
  }
  if (existingCount >= maxAutoFrames) return note;

  let mutated = false;
  const next = cloneCourseNote(note);
  for (const section of next.sections) {
    if (existingCount >= maxAutoFrames) break;
    if (APPENDIX_SECTION_TITLE_REGEX.test(section.title)) continue;
    if (section.blocks.some((b) => b.type === 'video_frame')) continue;
    if (section.blocks.length >= MAX_COURSE_BLOCKS_PER_SECTION) continue;
    const plan = pickOptimalFrameSecondsForSection(section);
    if (!plan) continue;
    const insertAt = Math.max(0, Math.min(section.blocks.length, plan.insertBeforeIndex));
    section.blocks.splice(insertAt, 0, {
      type: 'video_frame',
      timestampMs: plan.seconds * 1000,
      alt: plan.alt,
      annotations: []
    });
    existingCount++;
    mutated = true;
  }
  return mutated ? next : note;
}

/**
 * 将历史条目正文规整为人类与大模型均可直接阅读的纯 Markdown：
 * - 若为结构化课程总结 JSON，则转为不含 base64 图片的干净 Markdown，
 *   防止历史卡片预览显示原始 JSON、或历史问答/多视频对比/合集总结把几十万字符 base64 塞进模型上下文；
 * - 普通 Markdown 原样返回。
 */
export function extractReadableHistoryMarkdown(rawMarkdown: string, mode?: string): string {
  const trimmed = rawMarkdown.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('"sections"')) {
    return rawMarkdown;
  }
  if (mode && mode !== 'classroom') {
    return rawMarkdown;
  }
  const parsed = parseCourseNoteReply(trimmed, {}, { preserveLocalMeta: true });
  if (!parsed.ok) return rawMarkdown;
  return courseNoteToMarkdown(parsed.note, { includeFrameImages: false });
}

/**
 * 剥离序列化课程总结 JSON 中内联的 data:image/ base64 截图数据（保留 timestampMs、alt、annotations 与全部文字板书），
 * 用于限制较早历史记录在 chrome.storage.local 中的占用体积；再次打开该课程时会自动离屏重新提取高清板书。
 */
export function stripCourseNoteEmbeddedImages(rawMarkdown: string): string {
  const trimmed = rawMarkdown.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('data:image/')) {
    return rawMarkdown;
  }
  const parsed = parseCourseNoteReply(trimmed, {}, { preserveLocalMeta: true });
  if (!parsed.ok) return rawMarkdown;
  let stripped = false;
  for (const sec of parsed.note.sections) {
    for (const blk of sec.blocks) {
      if (blk.type === 'video_frame' && blk.src && blk.src.toLowerCase().startsWith('data:image/')) {
        delete blk.src;
        delete blk.frameQuality;
        stripped = true;
      }
    }
  }
  return stripped ? JSON.stringify(parsed.note) : rawMarkdown;
}

export interface CourseNoteFrameLocatorRef {
  sectionIndex: number;
  blockIndex: number;
  sectionTitle: string;
  origTimestampMs?: number;
  alt?: string;
}

/**
 * 异步离屏截帧期间若用户在抽屉中增删了章节，安全重定位目标 video_frame 槽位，避免写到错位章节引发图不对文。
 */
export function locateCourseNoteFrameSlot(
  note: CourseNote,
  ref: CourseNoteFrameLocatorRef
): { sectionIndex: number; blockIndex: number } | null {
  const matchesBlock = (blk: CourseNoteBlock | undefined): boolean => {
    if (!blk || blk.type !== 'video_frame') return false;
    if (ref.origTimestampMs !== undefined && blk.timestampMs === ref.origTimestampMs) return true;
    if (ref.alt && blk.alt === ref.alt) return true;
    return ref.origTimestampMs === undefined && !ref.alt;
  };

  // 1. 优先校验原索引是否仍指向同一章节与同一帧槽位
  const directSec = note.sections[ref.sectionIndex];
  if (directSec && directSec.title === ref.sectionTitle) {
    const directBlk = directSec.blocks[ref.blockIndex];
    if (directBlk?.type === 'video_frame' && matchesBlock(directBlk)) {
      return { sectionIndex: ref.sectionIndex, blockIndex: ref.blockIndex };
    }
    const foundInDirect = directSec.blocks.findIndex((b) => matchesBlock(b));
    if (foundInDirect >= 0) {
      return { sectionIndex: ref.sectionIndex, blockIndex: foundInDirect };
    }
  }

  // 2. 章节发生了插入/删除位移：按章节标题 + 槽位指纹重定位
  for (let si = 0; si < note.sections.length; si++) {
    const sec = note.sections[si];
    if (sec.title !== ref.sectionTitle) continue;
    const bi = sec.blocks.findIndex((b) => matchesBlock(b));
    if (bi >= 0) return { sectionIndex: si, blockIndex: bi };
  }
  return null;
}

/** 切换课程总结的本地收藏状态，记录真实的本地保存时间（不伪造模型字段）。 */
export function toggleCourseNoteSaved(note: CourseNote, now = new Date()): CourseNote {
  const next = cloneCourseNote(note);
  if (next.isSaved) {
    delete next.isSaved;
    delete next.savedAt;
  } else {
    const pad = (n: number) => String(n).padStart(2, '0');
    next.isSaved = true;
    next.savedAt = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }
  return next;
}

/** 提取某章节的可读要点摘要，用于一键收藏到跨视频知识库/复习卡。 */
export function buildSectionReviewCardText(section: CourseNoteSection): string {
  const lines: string[] = [section.title];
  for (const block of section.blocks) {
    if (block.type === 'paragraph') {
      const text = renderChildrenToMarkdown(block.children);
      if (text) lines.push(text);
    } else if (block.type === 'board') {
      const boardText = block.lines
        .map((line) => renderChildrenToMarkdown(line))
        .filter(Boolean)
        .join('；');
      if (boardText) lines.push(`${block.label}：${boardText}`);
    }
    if (lines.join(' ').length >= 260) break;
  }
  return lines.join(' — ').slice(0, 320);
}
