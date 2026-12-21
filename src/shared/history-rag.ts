import { extractReadableHistoryMarkdown } from './course-note-model';
import { formatSeconds } from './time';
import type { SavedHighlightItem, SummaryHistoryEntry } from './types';

export interface HistoryRetrievalResult {
  matchedHistory: SummaryHistoryEntry[];
  matchedBookmarks: SavedHighlightItem[];
  contextPrompt: string;
}

const STOP_WORDS = new Set([
  '什么',
  '哪些',
  '怎么',
  '如何',
  '为什么',
  '有没有',
  '一下',
  '视频',
  '之前',
  '看过',
  '总结',
  '历史',
  '里',
  '的',
  '了',
  '吗',
  '呢',
  '吧',
  '啊',
  '和',
  '与',
  '或',
  '及',
  'the',
  'and',
  'for',
  'with',
  'about',
  'what',
  'which',
  'how',
  'why'
]);

/**
 * 中英混合分词：提取英文/数字词元 + 中文 2-gram 与连续短语，用于轻量本地相关性召回。
 */
export function extractSearchTerms(query: string): string[] {
  const lower = query.toLowerCase().trim();
  if (!lower) return [];

  const terms = new Set<string>();

  // 英文/数字完整标识符（如 rtx4060、whisper、qwen3、python）
  const asciiMatches = lower.match(/[a-z0-9][a-z0-9._+-]{1,}/g) ?? [];
  for (const w of asciiMatches) {
    if (!STOP_WORDS.has(w)) {
      terms.add(w);
    }
  }

  // 中文连续片段切分 2-gram / 3-gram
  const cjkRuns = lower.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 4 && !STOP_WORDS.has(run)) {
      terms.add(run);
    }
    for (let i = 0; i <= run.length - 2; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOP_WORDS.has(bi)) {
        terms.add(bi);
      }
    }
  }

  return [...terms].slice(0, 32);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
    if (count >= 8) break;
  }
  return count;
}

/**
 * 在本地全部历史总结与跨视频收藏知识库中，按中英混合相关度召回最契合的上下文片段。
 */
export function retrieveRelevantHistoryAndBookmarks(
  question: string,
  history: SummaryHistoryEntry[],
  bookmarks: SavedHighlightItem[],
  options: { maxHistory?: number; maxBookmarks?: number; maxChars?: number } = {}
): HistoryRetrievalResult {
  const normalizeLimit = (value: number | undefined, fallback: number) =>
    value === undefined ? fallback : Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const maxHistory = normalizeLimit(options.maxHistory, 7);
  const maxBookmarks = normalizeLimit(options.maxBookmarks, 8);
  const maxChars =
    options.maxChars === undefined
      ? 24000
      : Number.isFinite(options.maxChars)
        ? Math.max(0, Math.floor(options.maxChars))
        : 0;
  if (maxChars === 0) {
    return { matchedHistory: [], matchedBookmarks: [], contextPrompt: '' };
  }

  const terms = extractSearchTerms(question);

  // 对历史记录评分（同一 videoKey 只取最新一篇避免重复占配额）
  const dedupHistory: SummaryHistoryEntry[] = [];
  const seenVideo = new Set<string>();
  for (const item of history) {
    const vk = item.videoKey || `${item.bvid}#p${item.page}`;
    if (seenVideo.has(vk)) continue;
    seenVideo.add(vk);
    dedupHistory.push(item);
  }

  const readableMap = new Map<string, string>();
  const getReadable = (item: SummaryHistoryEntry): string => {
    const cached = readableMap.get(item.key);
    if (cached !== undefined) return cached;
    const text = extractReadableHistoryMarkdown(item.markdown, item.mode);
    readableMap.set(item.key, text);
    return text;
  };

  const scoredHistory = dedupHistory.map((item, idx) => {
    const titleL = item.title.toLowerCase();
    const ownerL = item.ownerName.toLowerCase();
    const bodyL = getReadable(item).toLowerCase();

    let score = 0;
    for (const term of terms) {
      const weight = term.length >= 3 ? 1.4 : 1;
      if (titleL.includes(term)) score += 6 * weight;
      if (ownerL.includes(term)) score += 4 * weight;
      const bodyHits = countOccurrences(bodyL, term);
      if (bodyHits > 0) score += Math.min(bodyHits, 5) * 2 * weight;
    }

    // 轻微的新鲜度加成，保证同分时最新记录优先
    const recencyBonus = Math.max(0, 1 - idx * 0.01);
    return { item, score, recencyBonus };
  });

  scoredHistory.sort((a, b) => b.score - a.score || b.recencyBonus - a.recencyBonus);

  let historyCandidates: SummaryHistoryEntry[];
  const positiveHistory = scoredHistory.filter((s) => s.score > 0);
  if (positiveHistory.length > 0) {
    historyCandidates = positiveHistory.slice(0, maxHistory).map((s) => s.item);
  } else {
    // 提问偏泛（如「帮我总结一下最近看过的视频」）时，兜底取最近若干篇
    historyCandidates = dedupHistory.slice(0, Math.min(maxHistory, 6));
  }

  const scoredBookmarks = bookmarks.map((item, idx) => {
    const hay = `${item.title} ${item.ownerName} ${item.text} ${item.note}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (hay.includes(term)) {
        score += term.length >= 3 ? 4 : 2.5;
      }
      if (item.note.toLowerCase().includes(term)) {
        score += 3;
      }
    }
    return { item, score, idx };
  });

  scoredBookmarks.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const bookmarkCandidates: SavedHighlightItem[] =
    terms.length > 0
      ? scoredBookmarks.filter((s) => s.score > 0).slice(0, maxBookmarks).map((s) => s.item)
      : bookmarks.slice(0, Math.min(maxBookmarks, 5));

  interface PromptBookmark {
    item: SavedHighlightItem;
    text: string;
    note: string;
  }
  interface PromptHistory {
    item: SummaryHistoryEntry;
    markdown: string;
  }
  const assemblePrompt = (bm: PromptBookmark[], hist: PromptHistory[]): string => {
    const sections: string[] = [];
    if (bm.length > 0) {
      const lines = bm.map(({ item, text, note }, i) => {
        const ts =
          typeof item.seconds === 'number'
            ? ` [${item.timeLabel || formatSeconds(item.seconds)}]`
            : '';
        const notePart = note.trim() ? ` | 个人批注：${note.trim()}` : '';
        return `${i + 1}. 《${item.title}》（UP：${item.ownerName}，链接：${item.url}）${ts}：${text}${notePart}`;
      });
      sections.push(`【用户主动收藏的跨视频重点与批注】\n${lines.join('\n')}`);
    }
    if (hist.length > 0) {
      const blocks = hist.map(
        ({ item, markdown }, i) =>
          `### 历史视频 ${i + 1}：《${item.title}》\nUP 主：${item.ownerName} | 时长：${formatSeconds(item.duration)} | 链接：${item.url}\n\n${markdown}`
      );
      sections.push(
        `【命中相关历史视频总结（共 ${hist.length} 篇）】\n\n${blocks.join('\n\n---\n\n')}`
      );
    }
    return sections.join('\n\n====================\n\n');
  };
  const truncated = (text: string, length: number): string =>
    length >= text.length ? text : length <= 0 ? '' : `${text.slice(0, length)}…`;
  /** 在 [0, text.length] 中找满足预算的最大前缀长度；零长度也不满足时返回 -1。 */
  const maxFittingLength = (
    text: string,
    fits: (candidate: string) => boolean
  ): number => {
    if (!fits('')) return -1;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(truncated(text, mid))) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  // 收藏先按相关度贪心装入；放不下时优先保留高相关条目的批注，再按预算截断正文/批注。
  const selectedBookmarks: PromptBookmark[] = [];
  for (const item of bookmarkCandidates) {
    const full: PromptBookmark = { item, text: item.text, note: item.note };
    const fits = (text: string, note: string) =>
      assemblePrompt([...selectedBookmarks, { item, text, note }], []).length <= maxChars;
    if (fits(item.text, item.note)) {
      selectedBookmarks.push(full);
      continue;
    }
    let chosen: PromptBookmark | null = null;
    const textLength = maxFittingLength(item.text, (text) => fits(text, item.note));
    if (textLength >= 0) {
      chosen = { item, text: truncated(item.text, textLength), note: item.note };
    } else {
      const noteLength = maxFittingLength(item.note, (note) => fits('', note));
      if (noteLength >= 0) {
        chosen = { item, text: '', note: truncated(item.note, noteLength) };
      }
    }
    if (chosen) selectedBookmarks.push(chosen);
  }

  // 历史同样只在真实装入提示词后才进入 matchedHistory；单篇过长时按字符预算截断正文。
  const selectedHistory: PromptHistory[] = [];
  for (const item of historyCandidates) {
    const readableMd = getReadable(item);
    const fits = (markdown: string) =>
      assemblePrompt(selectedBookmarks, [...selectedHistory, { item, markdown }]).length <=
      maxChars;
    if (fits(readableMd)) {
      selectedHistory.push({ item, markdown: readableMd });
      continue;
    }
    const length = maxFittingLength(readableMd, fits);
    if (length >= 0) {
      selectedHistory.push({ item, markdown: truncated(readableMd, length) });
    }
  }
  const matchedBookmarks = selectedBookmarks.map(({ item }) => item);
  const matchedHistory = selectedHistory.map(({ item }) => item);
  const contextPrompt = assemblePrompt(selectedBookmarks, selectedHistory);
  return {
    matchedHistory,
    matchedBookmarks,
    contextPrompt
  };
}
