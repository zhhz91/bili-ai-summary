import drawerCss from './drawer.css?inline';
import {
  ensureKatexStyleInShadow,
  renderCourseNoteHtml,
  renderCourseNoteOutlineListHtml,
  renderCourseNoteTitleHtml,
  renderSingleCourseNoteFrameHtml
} from './course-note';
import {
  addCourseNoteSubsection,
  buildSectionReviewCardText,
  clearCourseNoteVideoFrame,
  cloneCourseNote,
  courseNoteToMarkdown,
  deleteCourseNoteSection,
  extractReadableHistoryMarkdown,
  findActiveCourseNoteSectionIndex,
  insertCourseNoteVideoFrameByTimestamp,
  setCourseNoteVideoFrame,
  shouldDisplayCourseNoteSectionTime,
  toggleCourseNoteSaved,
  updateCourseNoteSection,
  type CourseNote,
  type CourseNoteBlockEdit
} from '../shared/course-note-model';
import { openScreenshotImageEditor } from './image-editor';
import { renderSummaryPoster } from './poster';
import {
  buildBookmarksExportMarkdown,
  buildExportMarkdown,
  buildPlainSubtitleText,
  buildSrtSubtitleText,
  planScreenshotInsertions,
  sanitizeFilename
} from '../shared/export';
import {
  buildChatTurnRailItems,
  findActiveTurnIndex,
  renderChatTurnRailButtonsHtml
} from '../shared/chat-rail';
import { escapeHtml, renderMarkdown } from '../shared/markdown';
import { parseMarkdownToMindMapTree, renderMindMapSvg } from '../shared/mindmap';
import { formatPosterMathText } from '../shared/poster';
import {
  SUMMARY_MODE_GROUP_OPTIONS,
  getDefaultSummaryModeForGroup,
  getSummaryModeGroupForMode,
  getSummaryModeOptionsForGroup,
  isSummaryModeInGroup,
  normalizeSummaryModeGroup,
  normalizeCustomPromptPresetId
} from '../shared/presets';
import { formatSeconds, parseTimestampToSeconds } from '../shared/time';
import {
  buildNormalizedTocItems,
  findActiveTocId,
  type RawTocEntry,
  type SummaryTocItem
} from '../shared/toc';
import type {
  AbLoopState,
  ChatTurn,
  CustomPromptPresetId,
  CustomPromptTemplate,
  ModelProfile,
  SavedHighlightItem,
  ScreenshotNote,
  SummaryHistoryEntry,
  SummaryMode,
  SummaryModeGroup,
  TokenUsage,
  VideoBriefMeta,
  VideoContext
} from '../shared/types';

export type DrawerViewState =
  | { kind: 'idle' }
  | { kind: 'loading'; message: string }
  | { kind: 'no_config'; message: string }
  | {
      kind: 'need_fallback';
      videoMeta: VideoBriefMeta;
      isLoggedIn: boolean;
      asrConfigured: boolean;
      reason: string;
    }
  | { kind: 'streaming'; markdown: string; statusMessage?: string }
  | {
      kind: 'done';
      markdown: string;
      durationMs: number;
      usage?: TokenUsage;
      fromHistory?: boolean;
      /** 产出这份总结时的模型标签；历史回看时不能拿当前选中模型来冒充。 */
      modelLabel?: string;
      /** 服务端未返回 finish_reason 且未明确截断（additive 字段）：仅用于温和提示内容可能不完整。 */
      incomplete?: boolean;
    }
  | { kind: 'error'; message: string; markdownSoFar?: string }
  | {
      /** 学习模式 · 标准模式：AI 按「课程总结」模板生成的结构化学习总结。 */
      kind: 'course_note';
      note: CourseNote;
      generated?: boolean;
      durationMs?: number;
      usage?: TokenUsage;
      fromHistory?: boolean;
      modelLabel?: string;
    };

export interface DrawerFloatRect {
  left: number;
  top: number;
  height: number;
}

export interface DrawerCallbacks {
  onClose: () => void;
  onOpenOptions: (section?: 'custom-templates') => void;
  onRegenerate: (opts: { allowFallback: boolean; useAsr?: boolean }) => void;
  onAbort: () => void;
  onModeChange: (mode: SummaryMode, group: SummaryModeGroup) => void;
  onCustomPromptPresetChange?: (presetId: CustomPromptPresetId, group?: SummaryModeGroup) => void;
  onProfileChange: (profileId: string) => void;
  onSeek: (seconds: number) => void;
  onWidthCommit: (width: number) => void;
  onFloatCommit?: (rect: DrawerFloatRect | null) => void;
  onSendChat: (question: string, images?: string[]) => void;
  onClearChat: () => void;
  onCaptureScreenshot: () => void;
  onDeleteScreenshot: (id: string) => void;
  onUpdateScreenshotCaption: (id: string, caption: string) => void;
  onUpdateScreenshotImage: (id: string, dataUrl: string) => void;
  onSaveEditedMarkdown: (markdown: string) => Promise<boolean>;
  onReturnCurrentVideo: () => void;
  onAbSetStartNow: () => void;
  onAbSetEndNow: () => void;
  onAbSetManualRange: (startSec: number | null, endSec: number | null) => void;
  onAbToggle: () => void;
  onAbClear: () => void;
  onAbLoopSegment: (startSec: number, endSec: number) => void;
  onSendHistoryQa: (question: string) => void;
  onClearHistoryQa: () => void;
  onTranslateSubtitles: () => void;
  onRequestHistory: () => void;
  onDeleteHistory: (key: string) => void;
  onClearHistory: () => void;
  onOpenHistoryEntry: (entry: SummaryHistoryEntry) => void;
  onSwitchPart: (page: number) => void;
  onGenerateSeriesSummary: () => void;
  onRequestBookmarks: () => void;
  onAddBookmark: (item: { text: string; seconds?: number; timeLabel?: string }) => void;
  onUpdateBookmarkNote: (id: string, note: string) => void;
  onDeleteBookmark: (id: string) => void;
  onClearBookmarks: () => void;
  onCompareHistoryEntries: (entries: SummaryHistoryEntry[]) => void;
  onSaveCourseNote?: (note: CourseNote) => Promise<boolean>;
  onCaptureCourseFrame?: (opts: {
    seekSeconds?: number;
    restoreOriginal?: boolean;
  }) => Promise<{ src: string; seconds: number; label: string } | null>;
  onBatchCaptureCourseFrames?: () => void;
  /** 将已暂存截图归档插入课程总结成功后，静默移除对应旧暂存记录（不弹出二次确认）。 */
  onConsumeScreenshots?: (ids: string[]) => Promise<void>;
}

const HOST_ID = 'bili-ai-summary-drawer-host';
const DEFAULT_DRAWER_WIDTH = 440;
const WIDE_DRAWER_WIDTH = 640;
const CHROME_COLLAPSE_SCROLL_TOP = 28;
const CHROME_HOVER_HIDE_DELAY_MS = 520;
const MIN_DRAWER_WIDTH = 340;
const MAX_DRAWER_WIDTH = 1100;
const MIN_FLOAT_HEIGHT = 320;
const DRAG_MOVE_THRESHOLD_PX = 4;
const DOCK_SNAP_MARGIN_PX = 20;
const MAX_CHAT_IMAGES_PER_TURN = 4;
const CHAT_IMAGE_MAX_EDGE = 1280;
const CHAT_IMAGE_QUALITY = 0.85;
const CHAT_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const DEFAULT_CHAT_IMAGE_PROMPT = '请结合附带的图片进行分析并回答。';
const SAFE_CHAT_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const CHAT_IMAGE_BTN_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"></rect><circle cx="8.5" cy="9.5" r="1.5"></circle><path d="M21 16l-5-5L5 20"></path></svg>`;
const FOOTER_MORE_CHEVRON_SVG = `<svg class="footer-more-chevron" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 10 8 6 12 10"></polyline></svg>`;
const FOOTER_EDIT_SVG = `<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"></path></svg>`;
const FOOTER_COPY_SVG = `<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
const FOOTER_EXPORT_SVG = `<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
const FOOTER_POSTER_SVG = `<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`;

const EXPAND_ICON_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`;
const COLLAPSE_ICON_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`;

type ActiveTab = 'summary' | 'mindmap' | 'source' | 'parts' | 'history' | 'bookmarks';

export interface SpecialReportMeta {
  kind: 'series' | 'compare';
  title: string;
  badge: string;
  subtitle: string;
}

function getContextVideoKey(ctx: VideoContext | null): string {
  if (!ctx) return '';
  if (ctx.epId) return `ep${ctx.epId}`;
  return `${ctx.bvid}#p${ctx.page || 1}`;
}

function appendTimeParamToUrl(rawUrl: string, seconds: number): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set('t', String(Math.floor(seconds)));
    return parsed.toString();
  } catch {
    return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}t=${Math.floor(seconds)}`;
  }
}

export class SummaryDrawer {
  private host: HTMLDivElement;
  private shadow: ShadowRoot;
  private root: HTMLDivElement;
  private resizeHandle: HTMLDivElement;
  private resizeBottomHandle: HTMLDivElement;
  private dragBarEl: HTMLDivElement;
  private headerEl: HTMLElement;
  private dockBtn: HTMLButtonElement;
  private resizeBadge: HTMLDivElement;
  private profileSelect: HTMLSelectElement;
  private modeControlEl: HTMLDivElement;
  private modeBtn: HTMLButtonElement;
  private modeBtnLabel: HTMLSpanElement;
  private modeMenuEl: HTMLDivElement;
  private modeMenuOpen = false;
  private modeGroupButtons: HTMLButtonElement[] = [];
  private currentModeGroup: SummaryModeGroup = 'browse';
  private groupModeMemory: Record<SummaryModeGroup, SummaryMode> = {
    browse: 'standard',
    study: 'classroom'
  };
  private customTemplateBar!: HTMLDivElement;
  private customPresetOptionsEl!: HTMLDivElement;
  private customPresetDesc!: HTMLDivElement;
  private customTemplates: CustomPromptTemplate[] = [];
  private customPromptPresetId: CustomPromptPresetId = '';
  private customPickerOpen = false;
  private customPickerGroup: SummaryModeGroup = 'browse';
  private metaBar: HTMLDivElement;
  private bodyEl: HTMLDivElement;
  private chatBarEl: HTMLDivElement;
  private chatAttachmentsEl: HTMLDivElement;
  private chatImgBtn: HTMLButtonElement;
  private chatImgBadgeEl: HTMLSpanElement;
  private chatImageFileInput: HTMLInputElement;
  private chatInputEl: HTMLInputElement;
  private chatSendBtn: HTMLButtonElement;
  private footerStats: HTMLSpanElement;
  private footerStatsPrimary: HTMLSpanElement;
  private footerStatsSep: HTMLSpanElement;
  private footerStatsSecondary: HTMLSpanElement;
  private footerActions: HTMLDivElement;
  private toastEl: HTMLDivElement;
  private chatTurnTipEl!: HTMLDivElement;
  private activeChatTurnIndex = -1;
  private chatTurnJumpLockUntil = 0;
  private tabSummaryBtn: HTMLButtonElement;
  private tabMindmapBtn: HTMLButtonElement;
  private tabSourceBtn: HTMLButtonElement;
  private tabPartsBtn: HTMLButtonElement;
  private bookmarksBtn: HTMLButtonElement;
  private bookmarksBadge: HTMLSpanElement;
  private historyBtn: HTMLButtonElement;
  private abLoopBtn: HTMLButtonElement;
  private abLoopBar: HTMLDivElement;
  private navEarStackEl: HTMLDivElement;
  private navEarBtn: HTMLButtonElement;
  private navEarLabel: HTMLSpanElement;
  private navEarFollowBtn: HTMLButtonElement;
  private navEarToggleAllBtn: HTMLButtonElement;
  private navPopoverEl: HTMLDivElement;
  private navPopoverMode: 'none' | 'course_note' | 'toc' = 'none';
  private courseNoteOutlineSig = '';
  private tocTopBtn: HTMLButtonElement;
  private footerMoreOpen = false;
  private screenshotBtn: HTMLButtonElement;
  private screenshotBadge: HTMLSpanElement;
  private expandBtn: HTMLButtonElement;
  private chromeEl: HTMLDivElement;
  private chromeHideBtn: HTMLButtonElement;
  private chromePeekBtn: HTMLButtonElement;
  private chromePeekLabel: HTMLSpanElement;
  private chromeRevealZone: HTMLDivElement;

  private callbacks: DrawerCallbacks;
  private isOpen = false;
  private isDark = false;
  private drawerWidth = DEFAULT_DRAWER_WIDTH;
  private floatRect: DrawerFloatRect | null = null;
  private activeTab: ActiveTab = 'summary';
  private searchQuery = '';
  private sourceSearchRaw = '';
  private historySearchQuery = '';
  private historySearchRaw = '';
  private bookmarkSearchQuery = '';
  private bookmarkSearchRaw = '';
  private historyQaDraft = '';
  private compareMode = false;
  private selectedCompareKeys = new Set<string>();
  private abLoopOpen = false;
  private abLoopState: AbLoopState = { startSec: null, endSec: null, enabled: false, loopCount: 0 };
  private tocItems: SummaryTocItem[] = [];
  private tocElements = new Map<string, HTMLElement>();
  private tocSignature = '';
  private activeTocId: string | null = null;
  private tocPopoverOpen = false;
  private tocScrollRafPending = false;
  private tocFlashTimer: number | null = null;
  private tocJumpLockUntil = 0;
  private chromeCollapsed = false;
  private chromeManualHidden = false;
  private chromePointerInside = false;
  private chromeFocusInside = false;
  private chromeHoverHideTimer: number | null = null;
  private lastChromeScrollTop = 0;
  private sourceSubTab: 'subtitles' | 'comments' = 'subtitles';
  private historyQaOpen = false;
  private historyQaTurns: ChatTurn[] = [];
  private historyQaStreaming: string | null = null;
  private historyQaStatus = '';
  private historyQaSources: Array<{ key: string; title: string; ownerName: string; url: string }> = [];
  private followPlayback = true;
  private activeSubtitleIndex = -1;
  private translatingSubtitles = false;

  private context: VideoContext | null = null;
  private specialReport: SpecialReportMeta | null = null;
  private isForeignHistory = false;
  private isEditingSummary = false;
  private editDraftMarkdown = '';
  private editBaselineMarkdown = '';
  private editDraftVideoKey = '';
  private stashedEditDrafts = new Map<string, { draft: string; baseline: string }>();
  private isSavingEdit = false;
  private posterGenerating = false;
  private pendingScreenshotsDirty = false;
  private lastRenderedShotsSig = '';
  private streamingUpdateDeferred = false;
  private lastStreamingMarkdown = '';
  private chatRenderDeferred = false;
  private floatingChatEnabled = true;
  private viewState: DrawerViewState = { kind: 'idle' };
  // 课程总结的播放进度联动、自动跟随与本地编辑状态
  private lastPlayerTime = 0;
  private courseNoteActiveIndex = -1;
  private courseNoteAutoFollow = true;
  private courseNoteIsPlaying = false;
  private courseNotePendingDeleteIndex = -1;
  private courseNoteEditingSectionIndex = -1;
  private courseNoteCollapsedIndices = new Set<number>();
  private courseNoteUserScrollLockUntil = 0;
  private courseNoteLastFollowScrolledIndex = -1;
  private courseNoteSaving = false;
  private courseNoteHdProgress: { done: number; total: number } | null = null;
  private courseNoteHydratingFrames = false;
  private courseNoteLegacyShotsOpen = false;
  private courseFrameLightboxEl: HTMLDivElement | null = null;
  private noteDebounceTimers = new Map<string, number>();
  private profiles: ModelProfile[] = [];
  private activeProfileId = '';
  private currentMode: SummaryMode = 'standard';

  private chatHistory: ChatTurn[] = [];
  private chatStreamingText: string | null = null;
  private chatStatusText = '';
  private pendingChatImages: string[] = [];
  private chatImageEditGeneration = 0;
  private forceScrollChatBottom = false;
  private screenshots: ScreenshotNote[] = [];
  private historyEntries: SummaryHistoryEntry[] = [];
  private bookmarks: SavedHighlightItem[] = [];
  private summarizedPages = new Set<number>();

  // 思维导图交互状态
  private mmScale = 0.9;
  private mmTx = 12;
  private mmTy = 12;
  private mmUserAdjusted = false;
  private lastRenderedMindmapSvg = '';
  private lastRenderedMindmapSize = { width: 800, height: 500 };

  private toastTimer: number | null = null;
  private rafPending = false;
  private onWindowResizeBound: () => void;

  constructor(callbacks: DrawerCallbacks) {
    this.callbacks = callbacks;

    document.getElementById(HOST_ID)?.remove();

    this.host = document.createElement('div');
    this.host.id = HOST_ID;
    this.host.style.cssText =
      'position: fixed; top: 0; right: 0; width: 0; height: 0; pointer-events: none; z-index: 2147483000;';
    const shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow = shadow;

    const styleEl = document.createElement('style');
    styleEl.textContent = drawerCss;
    shadow.appendChild(styleEl);

    this.root = document.createElement('div');
    this.root.className = 'drawer-root';
    this.root.innerHTML = `
      <div class="drawer-drag-bar" id="drawer-drag-bar" title="按住拖动自由移动面板位置（双击停靠回右侧）"></div>
      <div class="drawer-nav-ear-stack" id="drawer-nav-ear-stack">
        <button type="button" class="drawer-nav-ear" id="drawer-nav-ear" aria-expanded="false" aria-controls="drawer-nav-popover" title="随时打开章节大纲或目录，点击直达任意章节">
          <span class="drawer-nav-ear-arrow" aria-hidden="true">▸</span>
          <span id="drawer-nav-ear-label">大纲</span>
        </button>
        <button type="button" class="drawer-nav-ear-sub is-active" id="drawer-nav-ear-follow" data-cn-action="toggle-follow" aria-pressed="true" title="已开启随视频播放自动滚动定位到当前章节，点击关闭">跟随播放</button>
        <button type="button" class="drawer-nav-ear-sub" id="drawer-nav-ear-toggle-all" data-cn-action="toggle-all" aria-label="收起全部章节">收起全部章节</button>
      </div>
      <div class="drawer-nav-popover" id="drawer-nav-popover" role="menu" aria-label="章节大纲与目录"></div>
      <div class="drawer-resize-handle" id="drawer-resize-handle" title="左右拖动调整面板宽度（双击恢复默认）"></div>
      <div class="drawer-resize-bottom" id="drawer-resize-bottom" title="上下拖动调整面板高度"></div>
      <div class="resize-badge" id="drawer-resize-badge" aria-hidden="true"></div>
      <div class="drawer-top-chrome" id="drawer-top-chrome">
        <div class="drawer-top-chrome-inner">
      <header class="drawer-header">
        <div class="header-left">
          <span class="header-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
              <path d="M12 2.75C12.55 7.45 14.55 9.45 19.25 10C14.55 10.55 12.55 12.55 12 17.25C11.45 12.55 9.45 10.55 4.75 10C9.45 9.45 11.45 7.45 12 2.75Z"/>
            </svg>
          </span>
          <div class="header-title-wrap">
            <h2 class="header-title">AI 视频总结</h2>
            <select class="profile-switcher" id="drawer-profile-select" title="切换 AI 模型配置"></select>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="icon-btn" id="drawer-abloop-btn" title="选定时间区间 A-B 重复循环播放">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="17 1 21 5 17 9"></polyline>
              <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
              <polyline points="7 23 3 19 7 15"></polyline>
              <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
            </svg>
          </button>
          <button type="button" class="icon-btn" id="drawer-screenshot-btn" title="截取当前视频画面加入笔记">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
              <circle cx="12" cy="13" r="4"></circle>
            </svg>
            <span class="icon-badge" id="drawer-screenshot-badge" style="display:none;">0</span>
          </button>
          <button type="button" class="icon-btn" id="drawer-bookmarks-btn" title="跨视频知识库 & 批注收藏本">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
            </svg>
            <span class="icon-badge" id="drawer-bookmarks-badge" style="display:none;">0</span>
          </button>
          <button type="button" class="icon-btn" id="drawer-history-btn" title="查看本地历史总结记录">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"></circle>
              <polyline points="12 6 12 12 16 14"></polyline>
            </svg>
          </button>
          <button type="button" class="icon-btn drawer-dock-btn" id="drawer-dock-btn" title="停靠回右侧边栏">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2"></rect>
              <line x1="15" y1="4" x2="15" y2="20"></line>
              <polyline points="9 9 12 12 9 15"></polyline>
            </svg>
          </button>
          <button type="button" class="icon-btn" id="drawer-expand-btn" title="切换宽屏视图">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="15 3 21 3 21 9"></polyline>
              <polyline points="9 21 3 21 3 15"></polyline>
              <line x1="21" y1="3" x2="14" y2="10"></line>
              <line x1="3" y1="21" x2="10" y2="14"></line>
            </svg>
          </button>
          <button type="button" class="icon-btn" id="drawer-settings-btn" title="打开模型、ASR 与提示词设置">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="3"></circle>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
            </svg>
          </button>
          <button type="button" class="icon-btn" id="drawer-close-btn" title="收起抽屉 (Esc)">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </header>

      <div class="chrome-hide-row">
        <button type="button" class="chrome-hide-btn" id="drawer-chrome-hide-btn" title="固定隐藏顶部抽屉：悬停、上滑都不会唤出，只能点顶部胶囊或此模式下的「点击恢复」按钮">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="3.5 7.5 8 3 12.5 7.5"></polyline>
            <polyline points="3.5 11.5 8 7 12.5 11.5"></polyline>
          </svg>
          <span>点击隐藏顶部抽屉</span>
        </button>
      </div>

      <div class="video-meta-bar" id="drawer-meta-bar" style="display: none;"></div>

      <div class="summary-mode-bar" id="drawer-summary-mode-bar" aria-label="使用场景与总结模式">
        <div class="mode-group-switch" role="group" aria-label="使用场景">
          ${SUMMARY_MODE_GROUP_OPTIONS.map((group) => `<button type="button" class="mode-group-btn${group.id === 'browse' ? ' active' : ''}" data-mode-group="${group.id}" aria-pressed="${group.id === 'browse' ? 'true' : 'false'}" title="${escapeHtml(group.shortDesc)}">${escapeHtml(group.label)}</button>`).join('')}
        </div>
        <div class="mode-control" id="drawer-mode-control">
          <button
            type="button"
            class="mode-select mode-trigger"
            id="drawer-mode-btn"
            aria-haspopup="menu"
            aria-expanded="false"
            aria-controls="drawer-mode-menu"
          >
            <span class="mode-trigger-label" id="drawer-mode-btn-label">标准总结</span>
            <svg class="mode-trigger-chevron" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="4 6 8 10 12 6"></polyline>
            </svg>
          </button>
          <div class="mode-menu" id="drawer-mode-menu" role="menu" aria-label="切换分支模式"></div>
        </div>
      </div>
      <div class="custom-template-bar" id="drawer-custom-template-bar" hidden>
        <div class="custom-template-head">
          <span class="custom-template-title">我的自定义模板</span>
          <div class="custom-template-head-actions">
            <button type="button" class="custom-template-manage-btn" data-custom-bar-action="manage" title="在设置页制作、编辑或删除自定义模板">管理/制作模板</button>
            <button type="button" class="custom-template-close-btn" id="drawer-custom-picker-close" data-custom-bar-action="close" title="收起模板选择栏" aria-label="收起模板选择栏" hidden>×</button>
          </div>
        </div>
        <div class="custom-preset-options" id="drawer-custom-preset-options" role="radiogroup" aria-label="自定义总结模板"></div>
        <div class="custom-preset-desc" id="drawer-custom-preset-desc"></div>
      </div>

      <div class="ab-loop-bar" id="drawer-abloop-bar"></div>
        </div>
      </div>
      <button type="button" class="chrome-peek" id="drawer-chrome-peek" title="显示顶部工具栏（悬停顶部或向上滚动）" aria-label="显示顶部工具栏" aria-controls="drawer-top-chrome">
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="3.5 6 8 10.5 12.5 6"></polyline>
        </svg>
        <span id="drawer-chrome-peek-label">顶部栏</span>
      </button>
      <div class="chrome-reveal-zone" id="drawer-chrome-reveal-zone" aria-hidden="true"></div>

      <div class="drawer-body" id="drawer-body"></div>

      <div class="chat-input-bar" id="drawer-chat-bar" style="display: none;">
        <div class="chat-attachments" id="drawer-chat-attachments" hidden></div>
        <div class="chat-input-row">
          <button
            type="button"
            id="drawer-chat-img-btn"
            class="chat-img-btn"
            title="添加图片（本地选图或 Ctrl+V 粘贴截图，最多 4 张，添加后可编辑标注）"
            aria-label="添加图片"
          >
            ${CHAT_IMAGE_BTN_SVG}
            <span class="chat-img-badge" id="drawer-chat-img-badge" hidden>0</span>
          </button>
          <input
            type="text"
            id="drawer-chat-input"
            class="chat-input"
            placeholder="针对本视频继续追问，可附带图片…"
          />
          <button type="button" id="drawer-chat-send" class="btn btn-primary btn-xs">追问</button>
        </div>
      </div>

      <footer class="drawer-footer">
        <div class="tab-group footer-tab-group" role="tablist" aria-label="视图切换">
          <button type="button" class="tab-btn active" id="tab-summary" role="tab" aria-selected="true">AI 总结</button>
          <button type="button" class="tab-btn" id="tab-mindmap" role="tab" aria-selected="false">导图</button>
          <button type="button" class="tab-btn" id="tab-source" role="tab" aria-selected="false" title="查看原文字幕">字幕</button>
          <button type="button" class="tab-btn" id="tab-parts" role="tab" aria-selected="false" title="查看分P目录" style="display:none;">分P</button>
        </div>
        <span class="footer-stats" id="drawer-footer-stats" role="status" aria-live="polite">
          <span class="footer-stats-primary" id="drawer-footer-stats-primary"></span>
          <span class="footer-stats-sep" id="drawer-footer-stats-sep" aria-hidden="true" hidden> · </span>
          <span class="footer-stats-secondary" id="drawer-footer-stats-secondary" hidden></span>
        </span>
        <div class="footer-right">
          <button type="button" class="toc-top-btn" id="drawer-toc-top" title="回到顶部" aria-label="回到顶部">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="12" y1="19" x2="12" y2="5"></line>
              <polyline points="5.5 11.5 12 5 18.5 11.5"></polyline>
            </svg>
          </button>
          <div class="footer-actions" id="drawer-footer-actions"></div>
        </div>
      </footer>

      <div class="chat-turn-tip" id="drawer-chat-turn-tip" role="tooltip" hidden></div>
      <div class="drawer-toast" id="drawer-toast" role="status" aria-live="polite"></div>
    `;

    shadow.appendChild(this.root);

    // 隐藏文件选择框挂在 this.root 之外，避免被 this.root 的 isTrusted capture 拦截器挡住程序化触发；
    // 真实点击仅由用户手势在 #drawer-chat-img-btn（位于 this.root 内）上发起。
    this.chatImageFileInput = document.createElement('input');
    this.chatImageFileInput.type = 'file';
    this.chatImageFileInput.id = 'drawer-chat-img-file';
    this.chatImageFileInput.accept = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';
    this.chatImageFileInput.multiple = true;
    this.chatImageFileInput.style.display = 'none';
    shadow.appendChild(this.chatImageFileInput);

    this.resizeHandle = this.root.querySelector('#drawer-resize-handle')!;
    this.resizeBottomHandle = this.root.querySelector('#drawer-resize-bottom')!;
    this.dragBarEl = this.root.querySelector('#drawer-drag-bar')!;
    this.headerEl = this.root.querySelector('.drawer-header')!;
    this.dockBtn = this.root.querySelector('#drawer-dock-btn')!;
    this.resizeBadge = this.root.querySelector('#drawer-resize-badge')!;
    this.profileSelect = this.root.querySelector('#drawer-profile-select')!;
    this.modeControlEl = this.root.querySelector('#drawer-mode-control')!;
    this.modeBtn = this.root.querySelector('#drawer-mode-btn')!;
    this.modeBtnLabel = this.root.querySelector('#drawer-mode-btn-label')!;
    this.modeMenuEl = this.root.querySelector('#drawer-mode-menu')!;
    this.modeGroupButtons = Array.from(
      this.root.querySelectorAll<HTMLButtonElement>('.mode-group-btn[data-mode-group]')
    );
    this.renderModeSelectOptions('browse');
    this.customTemplateBar = this.root.querySelector('#drawer-custom-template-bar')!;
    this.customPresetOptionsEl = this.root.querySelector('#drawer-custom-preset-options')!;
    this.customPresetDesc = this.root.querySelector('#drawer-custom-preset-desc')!;
    this.renderCustomTemplateBar();
    this.metaBar = this.root.querySelector('#drawer-meta-bar')!;
    this.bodyEl = this.root.querySelector('#drawer-body')!;
    this.chatTurnTipEl = this.root.querySelector('#drawer-chat-turn-tip')!;
    this.chatBarEl = this.root.querySelector('#drawer-chat-bar')!;
    this.chatAttachmentsEl = this.root.querySelector('#drawer-chat-attachments')!;
    this.chatImgBtn = this.root.querySelector('#drawer-chat-img-btn')!;
    this.chatImgBadgeEl = this.root.querySelector('#drawer-chat-img-badge')!;
    this.chatInputEl = this.root.querySelector('#drawer-chat-input')!;
    this.chatSendBtn = this.root.querySelector('#drawer-chat-send')!;
    this.footerStats = this.root.querySelector('#drawer-footer-stats')!;
    this.footerStatsPrimary = this.root.querySelector('#drawer-footer-stats-primary')!;
    this.footerStatsSep = this.root.querySelector('#drawer-footer-stats-sep')!;
    this.footerStatsSecondary = this.root.querySelector('#drawer-footer-stats-secondary')!;
    this.footerActions = this.root.querySelector('#drawer-footer-actions')!;
    this.toastEl = this.root.querySelector('#drawer-toast')!;
    this.tabSummaryBtn = this.root.querySelector('#tab-summary')!;
    this.tabMindmapBtn = this.root.querySelector('#tab-mindmap')!;
    this.tabSourceBtn = this.root.querySelector('#tab-source')!;
    this.tabPartsBtn = this.root.querySelector('#tab-parts')!;
    this.bookmarksBtn = this.root.querySelector('#drawer-bookmarks-btn')!;
    this.bookmarksBadge = this.root.querySelector('#drawer-bookmarks-badge')!;
    this.historyBtn = this.root.querySelector('#drawer-history-btn')!;
    this.abLoopBtn = this.root.querySelector('#drawer-abloop-btn')!;
    this.abLoopBar = this.root.querySelector('#drawer-abloop-bar')!;
    this.navEarStackEl = this.root.querySelector('#drawer-nav-ear-stack')!;
    this.navEarBtn = this.root.querySelector('#drawer-nav-ear')!;
    this.navEarLabel = this.root.querySelector('#drawer-nav-ear-label')!;
    this.navEarFollowBtn = this.root.querySelector('#drawer-nav-ear-follow')!;
    this.navEarToggleAllBtn = this.root.querySelector('#drawer-nav-ear-toggle-all')!;
    this.navPopoverEl = this.root.querySelector('#drawer-nav-popover')!;
    this.tocTopBtn = this.root.querySelector('#drawer-toc-top')!;
    this.screenshotBtn = this.root.querySelector('#drawer-screenshot-btn')!;
    this.screenshotBadge = this.root.querySelector('#drawer-screenshot-badge')!;
    this.expandBtn = this.root.querySelector('#drawer-expand-btn')!;
    this.chromeEl = this.root.querySelector('#drawer-top-chrome')!;
    this.chromeHideBtn = this.root.querySelector('#drawer-chrome-hide-btn')!;
    this.chromePeekBtn = this.root.querySelector('#drawer-chrome-peek')!;
    this.chromePeekLabel = this.root.querySelector('#drawer-chrome-peek-label')!;
    this.chromeRevealZone = this.root.querySelector('#drawer-chrome-reveal-zone')!;

    this.onWindowResizeBound = () => {
      this.applyWidth(this.drawerWidth);
      if (this.floatRect) {
        this.applyFloatRect(this.floatRect);
      }
    };
    window.addEventListener('resize', this.onWindowResizeBound);

    this.applyWidth(this.drawerWidth);
    this.bindStaticEvents();
  }

  public mount(): void {
    if (!document.contains(this.host) && document.body) {
      document.body.appendChild(this.host);
    }
  }

  public open(): void {
    this.mount();
    this.isOpen = true;
    this.resetChromeManualHide();
    this.chromePointerInside = false;
    this.chromeFocusInside = false;
    this.setChromeCollapsed(false, true);
    this.lastChromeScrollTop = this.bodyEl.scrollTop;
    this.root.classList.add('open');
    this.syncNavEarPlacement();
    this.syncNavEarState();
  }

  public close(): void {
    this.isOpen = false;
    this.resetChromeManualHide();
    this.chromePointerInside = false;
    this.chromeFocusInside = false;
    this.clearChromeHoverHideTimer();
    this.setChromeCollapsed(false, true);
    this.closeTocPopover();
    this.closeFooterMore();
    this.closeModeMenu();
    this.closeCourseFrameLightbox();
    this.root.classList.remove('open');
  }

  public getIsOpen(): boolean {
    return this.isOpen;
  }

  public getViewStateKind(): DrawerViewState['kind'] {
    return this.viewState.kind;
  }

  public rememberGroupDefaultMode(group: SummaryModeGroup, mode: SummaryMode): void {
    const resolvedGroup = getSummaryModeGroupForMode(mode, group);
    const resolvedMode = isSummaryModeInGroup(resolvedGroup, mode)
      ? mode
      : getDefaultSummaryModeForGroup(resolvedGroup);
    this.groupModeMemory[resolvedGroup] = resolvedMode;
  }

  public setDarkTheme(isDark: boolean): void {
    this.isDark = isDark;
    this.root.classList.toggle('dark', isDark);
    if (this.activeTab === 'mindmap') {
      this.renderBody();
    }
  }

  public setWidth(width: number): void {
    this.applyWidth(width);
    if (this.floatRect) {
      this.applyFloatRect(this.floatRect);
    } else {
      this.syncNavEarPlacement();
    }
  }

  public setFloatRect(rect: DrawerFloatRect | null): void {
    if (!rect) {
      this.dockToRight(false);
      return;
    }
    this.applyFloatRect(rect);
  }

  public setProfiles(profiles: ModelProfile[], activeProfileId: string): void {
    this.profiles = profiles;
    this.activeProfileId = activeProfileId;
    this.profileSelect.innerHTML = this.profiles
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}" ${p.id === activeProfileId ? 'selected' : ''}>${escapeHtml(p.name)} · ${escapeHtml(p.model || '未填模型')}</option>`
      )
      .join('');
  }

  private renderModeSelectOptions(group: SummaryModeGroup): void {
    const options = getSummaryModeOptionsForGroup(group);
    this.modeMenuEl.dataset.modeGroup = group;
    this.modeBtn.dataset.modeGroup = group;
    this.modeMenuEl.innerHTML = options
      .map((opt) => {
        const active = opt.id === this.currentMode;
        return `<div class="mode-menu-item" role="none">
          <button
            type="button"
            class="mode-menu-btn${active ? ' active' : ''}"
            role="menuitemradio"
            aria-checked="${active ? 'true' : 'false'}"
            data-mode-id="${opt.id}"
          >
            <span class="mode-menu-label">${escapeHtml(opt.label)}</span>
            <span class="mode-menu-check" aria-hidden="true">${active ? '✓' : ''}</span>
          </button>
          <div class="mode-menu-detail" role="tooltip">
            <div class="mode-menu-detail-title">${escapeHtml(opt.label)}</div>
            <div class="mode-menu-detail-desc">${escapeHtml(opt.shortDesc)}</div>
          </div>
        </div>`;
      })
      .join('');
  }

  public isModeMenuOpen(): boolean {
    return this.modeMenuOpen || this.modeControlEl.matches(':hover');
  }

  public closeModeMenu(dismissHover = true): void {
    this.modeMenuOpen = false;
    this.modeControlEl.classList.remove('is-open');
    this.modeBtn.setAttribute('aria-expanded', 'false');
    if (dismissHover) {
      this.modeControlEl.classList.add('is-dismissed');
    }
    const activeEl = this.shadow.activeElement;
    if (activeEl instanceof HTMLElement && this.modeControlEl.contains(activeEl)) {
      activeEl.blur();
    }
  }

  public setMode(mode: SummaryMode, group?: SummaryModeGroup): void {
    const resolvedGroup = getSummaryModeGroupForMode(mode, group);
    const resolvedMode = isSummaryModeInGroup(resolvedGroup, mode)
      ? mode
      : getDefaultSummaryModeForGroup(resolvedGroup);
    this.currentModeGroup = resolvedGroup;
    this.currentMode = resolvedMode;
    this.groupModeMemory[resolvedGroup] = resolvedMode;
    if (this.modeMenuEl.dataset.modeGroup !== resolvedGroup) {
      this.renderModeSelectOptions(resolvedGroup);
    }
    this.syncModePresentation(resolvedMode);
  }

  public setCustomTemplates(
    templates: CustomPromptTemplate[],
    activeId?: CustomPromptPresetId | string
  ): void {
    this.customTemplates = Array.isArray(templates) ? templates : [];
    if (activeId !== undefined) {
      this.customPromptPresetId = normalizeCustomPromptPresetId(activeId);
    }
    if (
      this.customTemplates.length > 0 &&
      !this.customTemplates.some((tpl) => tpl.id === this.customPromptPresetId)
    ) {
      this.customPromptPresetId = this.customTemplates[0].id;
    } else if (this.customTemplates.length === 0) {
      this.customPromptPresetId = '';
    }
    this.renderCustomTemplateBar();
  }

  public setCustomPromptPresetId(presetId: CustomPromptPresetId | string): void {
    this.customPromptPresetId = normalizeCustomPromptPresetId(presetId);
    this.syncCustomPresetPresentation();
  }

  private renderCustomTemplateBar(): void {
    const closeBtn = this.customTemplateBar.querySelector<HTMLButtonElement>('#drawer-custom-picker-close');
    if (closeBtn) {
      closeBtn.hidden = !(this.customPickerOpen && this.currentMode !== 'custom');
    }
    if (this.customTemplates.length === 0) {
      this.customPresetOptionsEl.innerHTML = `
        <div class="custom-template-empty">
          <span>还没有自定义模板</span>
          <button type="button" class="btn btn-primary btn-xs" data-custom-bar-action="manage">去设置制作模板</button>
        </div>
      `;
      this.customPresetDesc.textContent = '在设置页输入粗略想法，即可用 AI 生成精准提示词并二次编辑。';
      return;
    }
    this.customPresetOptionsEl.innerHTML = this.customTemplates
      .map(
        (tpl) =>
          `<button type="button" class="custom-preset-btn" role="radio" aria-checked="false" data-custom-preset-id="${escapeHtml(tpl.id)}" title="${escapeHtml(tpl.shortDesc)}">${escapeHtml(tpl.label)}</button>`
      )
      .join('');
    this.syncCustomPresetPresentation();
  }

  private syncCustomPresetPresentation(): void {
    const closeBtn = this.customTemplateBar.querySelector<HTMLButtonElement>('#drawer-custom-picker-close');
    if (closeBtn) {
      closeBtn.hidden = !(this.customPickerOpen && this.currentMode !== 'custom');
    }
    if (this.customTemplates.length === 0) return;
    const isActiveCustom = this.currentMode === 'custom';
    const active =
      (this.customPromptPresetId
        ? this.customTemplates.find((tpl) => tpl.id === this.customPromptPresetId)
        : undefined) ?? this.customTemplates[0];
    this.customPresetDesc.textContent = active
      ? `${isActiveCustom ? '当前模板 · ' : '点击选用 · '}${active.label}：${active.shortDesc}`
      : '';
    this.customTemplateBar.querySelectorAll<HTMLButtonElement>('[data-custom-preset-id]').forEach((btn) => {
      const selected = isActiveCustom && btn.dataset.customPresetId === active?.id;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.tabIndex = btn.dataset.customPresetId === active?.id ? 0 : -1;
    });
  }

  private syncModePresentation(mode: SummaryMode): void {
    const isClassroom = mode === 'classroom';
    const isStudy = this.currentModeGroup === 'study';
    const options = getSummaryModeOptionsForGroup(this.currentModeGroup);
    const activeOpt = options.find((opt) => opt.id === mode) ?? options[0];
    this.customTemplateBar.hidden = !this.customPickerOpen && mode !== 'custom';
    this.modeBtn.classList.toggle('is-classroom', isClassroom);
    this.modeBtn.classList.toggle('is-study', isStudy);
    if (activeOpt) {
      this.modeBtnLabel.textContent = activeOpt.label;
    }
    this.modeMenuEl.querySelectorAll<HTMLButtonElement>('.mode-menu-btn[data-mode-id]').forEach((btn) => {
      const active = btn.dataset.modeId === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      const checkEl = btn.querySelector('.mode-menu-check');
      if (checkEl) checkEl.textContent = active ? '✓' : '';
    });
    this.modeGroupButtons.forEach((btn) => {
      const active = btn.dataset.modeGroup === this.currentModeGroup;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    this.root.dataset.summaryMode = mode;
    this.root.dataset.summaryModeGroup = this.currentModeGroup;
    this.renderCustomTemplateBar();
  }

  private requestModeChange(nextMode: SummaryMode, nextGroup: SummaryModeGroup): void {
    const group = getSummaryModeGroupForMode(nextMode, nextGroup);
    const mode = isSummaryModeInGroup(group, nextMode)
      ? nextMode
      : getDefaultSummaryModeForGroup(group);
    if (mode === 'custom') {
      // 选择「自定义」仅展开模板选择栏，不提前弹确认框、不消耗 Token；等用户选定具体模板再执行。
      this.customPickerOpen = true;
      this.customPickerGroup = group;
      this.customTemplateBar.hidden = false;
      this.renderCustomTemplateBar();
      return;
    }
    if (group === this.currentModeGroup && mode === this.currentMode) {
      this.customPickerOpen = false;
      this.syncModePresentation(mode);
      return;
    }
    if (
      this.hasRegenerableResult() &&
      !window.confirm('切换大类或总结模式将替换当前摘要并重新生成（无可用缓存时会再次调用模型）。是否继续？')
    ) {
      this.setMode(this.currentMode, this.currentModeGroup);
      return;
    }
    this.customPickerOpen = false;
    this.currentModeGroup = group;
    this.currentMode = mode;
    this.groupModeMemory[group] = mode;
    if (this.modeMenuEl.dataset.modeGroup !== group) {
      this.renderModeSelectOptions(group);
    }
    this.syncModePresentation(mode);
    this.callbacks.onModeChange(mode, group);
  }

  public setContext(context: VideoContext | null): void {
    this.stashCurrentDraftIfDirty();
    this.context = context;
    this.specialReport = null;
    this.isForeignHistory = false;
    this.isEditingSummary = false;
    this.editDraftMarkdown = '';
    this.editBaselineMarkdown = '';
    this.editDraftVideoKey = '';
    this.sourceSubTab = 'subtitles';
    this.searchQuery = '';
    this.sourceSearchRaw = '';
    this.activeSubtitleIndex = -1;
    this.translatingSubtitles = false;
    this.mmUserAdjusted = false;
    this.pendingScreenshotsDirty = false;
    this.lastRenderedShotsSig = '';
    this.streamingUpdateDeferred = false;
    this.lastStreamingMarkdown = '';
    this.chatRenderDeferred = false;
    this.clearPendingChatImages();
    this.updateMetaBar();
    this.updateTabLabels();
    this.updateChatBarVisibility();
    if (this.activeTab === 'source' || this.activeTab === 'parts') {
      this.renderBody();
    }
  }

  public setForeignHistory(isForeign: boolean): void {
    this.isForeignHistory = isForeign;
    this.updateMetaBar();
  }

  public isEditing(): boolean {
    return this.isEditingSummary;
  }

  public isTocOpen(): boolean {
    return this.tocPopoverOpen;
  }

  public closeTocPopover(): void {
    if (!this.tocPopoverOpen) return;
    this.tocPopoverOpen = false;
    this.navPopoverEl.classList.remove('open');
    this.navEarBtn.classList.remove('open');
    this.navEarBtn.setAttribute('aria-expanded', 'false');
    this.scheduleChromeHoverHide(0);
  }

  public isFooterMoreOpen(): boolean {
    return this.footerMoreOpen;
  }

  public closeFooterMore(): void {
    if (!this.footerMoreOpen) return;
    this.footerMoreOpen = false;
    const menu = this.footerActions.querySelector<HTMLElement>('#drawer-footer-more-menu');
    const btn = this.footerActions.querySelector<HTMLButtonElement>('#drawer-footer-more-btn');
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  public cancelEditing(): void {
    if (!this.isEditingSummary || this.isSavingEdit) return;
    this.dropStashedDraft();
    this.isEditingSummary = false;
    this.editDraftMarkdown = '';
    this.editBaselineMarkdown = '';
    this.editDraftVideoKey = '';
    this.pendingScreenshotsDirty = false;
    this.updateChatBarVisibility();
    this.renderBody();
    this.renderFooter();
  }

  public setSpecialReport(report: SpecialReportMeta | null): void {
    this.stashCurrentDraftIfDirty();
    this.specialReport = report;
    if (report) {
      this.isForeignHistory = false;
    }
    this.isEditingSummary = false;
    this.editDraftMarkdown = '';
    this.editBaselineMarkdown = '';
    this.editDraftVideoKey = '';
    this.mmUserAdjusted = false;
    this.updateMetaBar();
    this.updateChatBarVisibility();
  }

  public setSubtitlesTranslated(translations: Record<number, string>): void {
    this.translatingSubtitles = false;
    if (this.context) {
      this.context.subtitles = this.context.subtitles.map((seg, idx) => ({
        ...seg,
        translated: translations[idx] || seg.translated
      }));
    }
    if (this.activeTab === 'source') {
      this.renderBody();
    }
  }

  public setTranslatingSubtitles(loading: boolean): void {
    this.translatingSubtitles = loading;
    if (this.activeTab === 'source') {
      this.renderBody();
    }
  }

  public highlightSubtitleAt(currentTime: number): void {
    if (!this.isOpen || this.activeTab !== 'source' || !this.context) return;
    if (
      this.context.source === 'fallback' ||
      this.context.hasTimestamps === false ||
      this.context.subtitles.length === 0
    ) {
      return;
    }

    const subs = this.context.subtitles;
    let found = -1;
    for (let i = 0; i < subs.length; i++) {
      const nextFrom = i + 1 < subs.length ? subs[i + 1].from : subs[i].to + 2;
      if (currentTime >= subs[i].from - 0.15 && currentTime < nextFrom) {
        found = i;
        break;
      }
    }

    if (found === this.activeSubtitleIndex) return;
    this.activeSubtitleIndex = found;

    const rows = this.bodyEl.querySelectorAll<HTMLElement>('.transcript-row[data-idx]');
    rows.forEach((row) => {
      const idx = Number(row.dataset.idx);
      const active = idx === found;
      row.classList.toggle('active-line', active);
      if (active && this.followPlayback && !this.searchQuery) {
        row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  }

  public setAbLoopState(state: AbLoopState): void {
    this.abLoopState = state;
    this.abLoopBtn.classList.toggle('active-btn', state.enabled || this.abLoopOpen);
    if (this.abLoopOpen) {
      const activeEl = this.shadow.activeElement;
      const isEditingAbTime =
        activeEl instanceof HTMLInputElement && activeEl.classList.contains('ab-time-input');
      if (isEditingAbTime) {
        // 用户正在手动输入起止时间，仅局部刷新循环计数徽章不重建输入框防丢焦点
        const badge = this.abLoopBar.querySelector<HTMLElement>('.ab-loop-badge');
        if (badge && state.enabled) {
          badge.textContent = `循环中 · 已循环 ${state.loopCount} 次`;
        }
        return;
      }
      this.renderAbLoopBar();
    }
  }

  public setHistoryQaState(
    turns: ChatTurn[],
    streamingText: string | null,
    statusText = '',
    sources?: Array<{ key: string; title: string; ownerName: string; url: string }>
  ): void {
    this.historyQaTurns = turns;
    this.historyQaStreaming = streamingText;
    this.historyQaStatus = statusText;
    if (sources) {
      this.historyQaSources = sources;
    }
    if (this.activeTab === 'history' && this.historyQaOpen) {
      this.renderHistoryQaSectionOnly();
    }
  }

  public setFloatingChatEnabled(enabled: boolean): void {
    this.floatingChatEnabled = enabled;
    this.updateChatBarVisibility();
  }

  public setChatState(
    history: ChatTurn[],
    streamingText: string | null,
    statusText = ''
  ): void {
    this.chatHistory = history;
    this.chatStreamingText = streamingText;
    this.chatStatusText = statusText;
    this.updateChatBarVisibility();

    if (this.activeTab === 'summary') {
      this.renderChatSectionOnly();
    }
  }

  /** 追问请求失败时，仅在输入区为空的前提下无损恢复文字与图片，避免切换模型后需重新传图。 */
  public restoreChatDraft(question: string, images?: string[]): void {
    const hasNewText = this.chatInputEl.value.trim().length > 0;
    const hasNewImages = this.pendingChatImages.length > 0;
    if (!hasNewText && question.trim() && question !== DEFAULT_CHAT_IMAGE_PROMPT) {
      this.chatInputEl.value = question;
    }
    if (!hasNewImages && images && images.length > 0) {
      const safeImgs = images
        .filter((src): src is string => typeof src === 'string' && SAFE_CHAT_IMAGE_DATA_URL.test(src.trim()))
        .slice(0, MAX_CHAT_IMAGES_PER_TURN);
      if (safeImgs.length > 0) {
        this.pendingChatImages = safeImgs;
        this.chatImageEditGeneration += 1;
        this.renderPendingChatImages();
      }
    }
  }

  public setScreenshots(shots: ScreenshotNote[]): void {
    this.screenshots = shots;
    if (shots.length > 0) {
      this.screenshotBadge.style.display = 'inline-block';
      this.screenshotBadge.textContent = String(shots.length);
    } else {
      this.screenshotBadge.style.display = 'none';
    }
    if (this.activeTab !== 'summary') return;
    if (this.viewState.kind === 'course_note') {
      this.renderCourseNoteLegacyShotsOnly();
      return;
    }
    if (this.viewState.kind !== 'done') return;
    if (this.isEditingSummary) {
      // 正在编辑总结正文：只更新数据，绝不重建编辑器/输入框；退出编辑后随 renderBody 同步
      this.pendingScreenshotsDirty = true;
      return;
    }
    const sig = this.computeShotsSignature(shots);
    if (sig === this.lastRenderedShotsSig) {
      // 仅批注文字变化：不重建 DOM，只同步非焦点输入框，保住当前焦点、光标与输入法组合态
      const activeEl = this.shadow.activeElement;
      const inputs = this.bodyEl.querySelectorAll<HTMLInputElement>('.screenshot-caption-input');
      const captionById = new Map(shots.map((shot) => [shot.id, shot.caption ?? '']));
      inputs.forEach((inp) => {
        if (inp === activeEl) return;
        const id = inp.dataset.shotId;
        if (id && captionById.has(id)) {
          const latest = captionById.get(id) ?? '';
          if (inp.value !== latest) inp.value = latest;
        }
      });
      this.pendingScreenshotsDirty = false;
      return;
    }
    if (this.hasEditableFocus()) {
      // 用户正聚焦在输入框（批注/追问等）时延后重建，失焦后再刷新
      this.pendingScreenshotsDirty = true;
      return;
    }
    this.pendingScreenshotsDirty = false;
    this.renderBody();
  }

  public getScreenshots(): ScreenshotNote[] {
    return this.screenshots;
  }

  public setHistoryEntries(entries: SummaryHistoryEntry[], summarizedPagesForCurrent: number[]): void {
    this.historyEntries = entries;
    this.summarizedPages = new Set(summarizedPagesForCurrent);
    // 清理已被删除或清空的历史记录幽灵勾选项
    const validKeys = new Set(entries.map((item) => item.key));
    for (const key of [...this.selectedCompareKeys]) {
      if (!validKeys.has(key)) {
        this.selectedCompareKeys.delete(key);
      }
    }
    if (entries.length < 2 && this.compareMode) {
      this.compareMode = false;
      this.selectedCompareKeys.clear();
    }
    if (this.activeTab === 'history') {
      const active = this.shadow.activeElement;
      const isTypingInput = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
      if (isTypingInput && this.bodyEl.contains(active)) {
        // 异步历史刷新时用户正在搜索或输入历史问答：只局部刷新列表，绝不重建面板夺焦/清空输入
        this.renderHistoryListOnly();
        return;
      }
      this.renderBody();
    } else if (this.activeTab === 'parts') {
      this.renderBody();
    }
  }

  public setBookmarks(items: SavedHighlightItem[]): void {
    const prevIds = this.bookmarks.map((b) => b.id).join(',');
    const nextIds = items.map((b) => b.id).join(',');
    this.bookmarks = items;
    if (items.length > 0) {
      this.bookmarksBadge.style.display = 'inline-block';
      this.bookmarksBadge.textContent = String(items.length);
    } else {
      this.bookmarksBadge.style.display = 'none';
    }
    if (this.activeTab === 'bookmarks') {
      const activeEl = this.shadow.activeElement;
      const isTypingNote =
        activeEl instanceof HTMLInputElement && activeEl.classList.contains('bookmark-note-input');
      if (isTypingNote && prevIds === nextIds) {
        // 用户正在编辑批注且条目集合未增删，仅静默同步其他非焦点输入框，绝不重绘打断焦点或输入法
        const inputs = this.bodyEl.querySelectorAll<HTMLInputElement>('.bookmark-note-input');
        const noteById = new Map(items.map((item) => [item.id, item.note]));
        inputs.forEach((inp) => {
          if (inp === activeEl) return;
          const id = inp.dataset.id;
          if (id && noteById.has(id)) {
            const latest = noteById.get(id) ?? '';
            if (inp.value !== latest) inp.value = latest;
          }
        });
        return;
      }
      this.renderBody();
    } else if (this.activeTab === 'summary' && this.viewState.kind === 'done' && !this.isEditingSummary) {
      this.decorateHighlightSaveButtons();
    } else if (this.activeTab === 'summary' && this.viewState.kind === 'course_note') {
      this.syncCourseNoteReviewCardButtons();
    }
  }

  public switchTab(tab: ActiveTab): void {
    this.closeFooterMore();
    this.activeTab = tab;
    this.syncTabActiveClass();
    if (tab === 'summary' && this.viewState.kind === 'done') {
      this.maybeRestoreStashedDraft();
    }
    this.updateChatBarVisibility();
    this.renderBody();
    this.syncChromeToScrollPosition();
  }

  public setState(state: DrawerViewState): void {
    const prevKind = this.viewState.kind;
    this.viewState = state;
    if (state.kind !== 'done' && this.isEditingSummary) {
      this.stashCurrentDraftIfDirty();
      this.isEditingSummary = false;
      this.editDraftMarkdown = '';
      this.editBaselineMarkdown = '';
      this.editDraftVideoKey = '';
    }

    // 流式输出期间：总结页走增量刷新；其他标签页不逐块整页重绘（避免抢焦点、重置导图缩放、破坏选区），
    // 完成或切换标签时再一次性渲染。
    if (state.kind === 'streaming' && this.activeTab !== 'summary') {
      this.updateStreamingFooterProgress();
      return;
    }
    if (state.kind === 'streaming' && prevKind === 'streaming' && this.activeTab === 'summary') {
      if (!this.rafPending) {
        this.rafPending = true;
        window.requestAnimationFrame(() => {
          this.rafPending = false;
          this.updateStreamingContent();
          this.updateStreamingFooterProgress();
        });
      }
      return;
    }

    if (state.kind === 'loading' || state.kind === 'need_fallback' || state.kind === 'no_config') {
      if (state.kind === 'loading') {
        this.clearPendingChatImages();
      }
      if (this.activeTab !== 'history') {
        this.activeTab = 'summary';
        this.syncTabActiveClass();
      }
    }

    // 从流式结束回到非总结标签：完成态只重绘真正依赖最终正文的导图，其余保留用户当前界面
    if (prevKind === 'streaming' && state.kind !== 'streaming' && this.activeTab !== 'summary') {
      this.updateChatBarVisibility();
      this.renderFooter();
      if (this.activeTab === 'mindmap') {
        this.renderBody();
      }
      return;
    }

    if (state.kind === 'done' && !this.isEditingSummary) {
      this.maybeRestoreStashedDraft();
    }

    this.updateChatBarVisibility();
    this.renderBody();
    this.renderFooter();
  }

  /** 播放器时间与播放态变化：同步课程总结「当前片段」高亮、音浪动画与可选自动跟随滚动。 */
  public onPlayerTime(currentTime: number, isPlaying?: boolean): void {
    this.lastPlayerTime = currentTime;
    if (typeof isPlaying === 'boolean') {
      this.courseNoteIsPlaying = isPlaying;
    }
    if (this.viewState.kind !== 'course_note') return;
    this.applyCourseNoteTimeClass(currentTime, true);
  }

  /** 由进度条课程章节点点击调用：展开并平滑定位到目标章节，闪亮聚焦。 */
  public focusCourseNoteSection(sectionIndex: number): void {
    if (this.viewState.kind !== 'course_note') return;
    if (sectionIndex < 0 || sectionIndex >= this.viewState.note.sections.length) return;
    if (this.activeTab !== 'summary') {
      this.switchTab('summary');
    }
    const target = this.bodyEl.querySelector<HTMLElement>(`.cn-section[data-cn-section="${sectionIndex}"]`);
    if (!target) return;
    this.courseNoteActiveIndex = sectionIndex;
    this.courseNoteLastFollowScrolledIndex = sectionIndex;
    this.setCourseNoteSectionCollapsed(target, false);
    this.courseNoteCollapsedIndices.delete(sectionIndex);
    this.syncCourseNoteToggleAllButton();
    this.bodyEl.querySelectorAll<HTMLElement>('.cn-section').forEach((el, i) => {
      el.classList.toggle('is-current', i === sectionIndex);
    });
    this.navPopoverEl.querySelectorAll<HTMLElement>('.cn-outline-link').forEach((el, i) => {
      el.classList.toggle('is-active', i === sectionIndex);
    });
    this.scrollBodyToElement(target, 'center');
    target.classList.add('is-focused');
    window.setTimeout(() => target.classList.remove('is-focused'), 1400);
  }

  private applyCourseNoteTimeClass(currentTime: number, allowAutoFollow = false): void {
    const state = this.viewState;
    if (state.kind !== 'course_note') return;
    const active = findActiveCourseNoteSectionIndex(state.note.sections, currentTime);
    const chosen = active >= 0 ? active : this.courseNoteActiveIndex;
    this.bodyEl.querySelectorAll<HTMLElement>('.cn-section').forEach((el, i) => {
      el.classList.toggle('is-current', i === chosen);
      const wave = el.querySelector<HTMLElement>('.cn-section-wave');
      wave?.classList.toggle('is-playing', this.courseNoteIsPlaying && i === chosen);
    });
    this.navPopoverEl.querySelectorAll<HTMLElement>('.cn-outline-link').forEach((el, i) => {
      el.classList.toggle('is-active', i === chosen);
    });

    // 开启「跟随播放」且用户当前未在编辑、近期未手动滚动画布时，自动在抽屉容器内居中定位当前章节
    if (
      allowAutoFollow &&
      this.courseNoteAutoFollow &&
      this.isOpen &&
      this.activeTab === 'summary' &&
      this.courseNoteEditingSectionIndex < 0 &&
      active >= 0 &&
      active !== this.courseNoteLastFollowScrolledIndex &&
      Date.now() >= this.courseNoteUserScrollLockUntil
    ) {
      const target = this.bodyEl.querySelector<HTMLElement>(`.cn-section[data-cn-section="${active}"]`);
      if (target) {
        this.courseNoteLastFollowScrolledIndex = active;
        if (target.classList.contains('is-collapsed')) {
          this.setCourseNoteSectionCollapsed(target, false);
          this.courseNoteCollapsedIndices.delete(active);
          this.syncCourseNoteToggleAllButton();
        }
        this.scrollBodyToElement(target, 'center');
      }
    }
  }

  private renderCourseNoteBody(
    s: Extract<DrawerViewState, { kind: 'course_note' }>,
    preserveUiState = false
  ): void {
    this.clearSummaryToc();
    const prevScrollTop = preserveUiState ? this.bodyEl.scrollTop : 0;
    if (!preserveUiState) {
      this.courseNoteActiveIndex = -1;
      this.courseNotePendingDeleteIndex = -1;
      this.courseNoteEditingSectionIndex = -1;
      this.courseNoteCollapsedIndices.clear();
      this.courseNoteLastFollowScrolledIndex = -1;
    }
    ensureKatexStyleInShadow(this.shadow);
    this.bodyEl.innerHTML = `<div id="cn-legacy-shots-host"></div>${renderCourseNoteHtml(s.note, {
      autoFollow: this.courseNoteAutoFollow,
      isPlaying: this.courseNoteIsPlaying,
      pendingDeleteIndex: this.courseNotePendingDeleteIndex,
      editingSectionIndex: this.courseNoteEditingSectionIndex,
      collapsedIndices: this.courseNoteCollapsedIndices,
      hdCaptureProgress: this.courseNoteHdProgress,
      hydratingFrames: this.courseNoteHydratingFrames
    })}<div id="drawer-chat-section-host"></div>`;
    this.lastStreamingMarkdown = '';
    this.streamingUpdateDeferred = false;
    if (preserveUiState && prevScrollTop > 0) {
      this.bodyEl.scrollTop = prevScrollTop;
    }
    this.syncChromeToScrollPosition();
    this.applyCourseNoteTimeClass(this.lastPlayerTime, false);
    this.syncCourseNoteReviewCardButtons();
    this.renderCourseNoteLegacyShotsOnly();
    this.renderChatSectionOnly(false);
    this.syncNavEarState();
  }

  /**
   * 仅当课程总结模式下仍存在未归档的旧截图（来自普通模式或升级前点击顶栏按钮暂存）时，
   * 渲染一条轻量的可折叠暂存条，支持单张或一键全部按时间戳插入对应章节；为空时不占任何空间。
   */
  private renderCourseNoteLegacyShotsOnly(): void {
    const host = this.bodyEl.querySelector<HTMLElement>('#cn-legacy-shots-host');
    if (!host) return;
    const shots = this.screenshots;
    if (this.viewState.kind !== 'course_note' || shots.length === 0) {
      host.innerHTML = '';
      return;
    }
    const itemsHtml = shots
      .map((shot) => {
        const cap = (shot.caption || '').trim();
        return `<div class="cn-legacy-shot-item" data-shot-id="${escapeHtml(shot.id)}">
          <img class="cn-legacy-shot-thumb" src="${escapeHtml(shot.dataUrl)}" alt="${escapeHtml(cap || shot.label)}" />
          <div class="cn-legacy-shot-meta">
            <button type="button" class="cn-time-link is-anchor-time" data-seconds="${shot.seconds}" title="跳转到 ${escapeHtml(shot.label)}">${escapeHtml(shot.label)}</button>
            <span class="cn-legacy-shot-cap">${escapeHtml(cap || '未插入课程章节的暂存截图')}</span>
          </div>
          <div class="cn-legacy-shot-actions">
            <button type="button" class="cn-tool-btn cn-tool-primary" data-cn-action="import-shot" data-shot-id="${escapeHtml(shot.id)}" title="按时间戳自动插入对应章节">插入</button>
            <button type="button" class="cn-tool-btn" data-action="edit-shot" data-shot-id="${escapeHtml(shot.id)}" title="标注或裁剪">编辑</button>
            <button type="button" class="cn-tool-btn" data-action="delete-shot" data-shot-id="${escapeHtml(shot.id)}" title="删除此暂存截图">删</button>
          </div>
        </div>`;
      })
      .join('');
    host.innerHTML = `<details class="cn-legacy-shots"${this.courseNoteLegacyShotsOpen ? ' open' : ''}>
      <summary class="cn-legacy-shots-summary">
        <span>暂存截图（${shots.length} 张 · 尚未插入课程正文）</span>
        <button type="button" class="cn-tool-btn cn-tool-primary" data-cn-action="import-all-shots" title="按各自时间戳一键插入对应课程章节">全部插入</button>
      </summary>
      <div class="cn-legacy-shots-list">${itemsHtml}</div>
    </details>`;
    const details = host.querySelector<HTMLDetailsElement>('.cn-legacy-shots');
    details?.addEventListener('toggle', () => {
      this.courseNoteLegacyShotsOpen = details.open;
    });
  }

  /**
   * 顶栏截图按钮在学习模式（课程总结）下的直通入口：
   * 按视频秒数精准插入对应章节正文（不拆开锚点与板书），自动展开并滚动定位闪亮提示。
   */
  public async insertCourseNoteFrameByTimestamp(frame: {
    src: string;
    seconds: number;
    label: string;
    alt?: string;
  }): Promise<boolean> {
    if (this.viewState.kind !== 'course_note') return false;
    if (this.activeTab !== 'summary') {
      this.switchTab('summary');
    }
    const secFloor = Math.max(0, Math.floor(frame.seconds));
    const res = insertCourseNoteVideoFrameByTimestamp(
      this.viewState.note,
      {
        src: frame.src,
        timestampMs: secFloor * 1000,
        alt: frame.alt?.trim() || '手动截图',
        frameQuality: 'hd'
      },
      { fallbackSectionIndex: this.courseNoteActiveIndex >= 0 ? this.courseNoteActiveIndex : 0 }
    );
    if (!res.ok) {
      this.showToast(res.error);
      return false;
    }
    this.courseNoteCollapsedIndices.delete(res.sectionIndex);
    const shortTitle = res.sectionTitle.length > 18 ? `${res.sectionTitle.slice(0, 18)}…` : res.sectionTitle;
    const saved = await this.commitCourseNoteMutation(res.note, {
      successToast: `已将 ${frame.label} 画面插入「${shortTitle}」`
    });
    if (!saved) return false;
    const frameEl = this.bodyEl.querySelector<HTMLElement>(
      `.cn-frame[data-cn-section="${res.sectionIndex}"][data-cn-block="${res.blockIndex}"]`
    );
    if (frameEl) {
      this.scrollBodyToElement(frameEl, 'center');
      frameEl.classList.add('is-focused');
      window.setTimeout(() => frameEl.classList.remove('is-focused'), 1600);
    }
    return true;
  }

  private async importLegacyScreenshotsToCourseNote(targetIds: string[]): Promise<void> {
    if (this.viewState.kind !== 'course_note') return;
    const idSet = new Set(targetIds);
    const toImport = this.screenshots
      .filter((s) => idSet.has(s.id))
      .sort((a, b) => a.seconds - b.seconds);
    if (toImport.length === 0) return;

    let currentNote = this.viewState.note;
    const importedIds: string[] = [];
    let lastInserted: { sectionIndex: number; blockIndex: number; sectionTitle: string } | null = null;
    let firstError = '';

    for (const shot of toImport) {
      const cap = (shot.caption || '').trim();
      const res = insertCourseNoteVideoFrameByTimestamp(
        currentNote,
        {
          src: shot.dataUrl,
          timestampMs: Math.max(0, Math.floor(shot.seconds)) * 1000,
          alt: cap ? `手动截图：${cap}` : '手动截图',
          frameQuality: 'hd'
        },
        { fallbackSectionIndex: this.courseNoteActiveIndex >= 0 ? this.courseNoteActiveIndex : 0 }
      );
      if (!res.ok) {
        if (!firstError) firstError = res.error;
        continue;
      }
      currentNote = res.note;
      importedIds.push(shot.id);
      lastInserted = {
        sectionIndex: res.sectionIndex,
        blockIndex: res.blockIndex,
        sectionTitle: res.sectionTitle
      };
      this.courseNoteCollapsedIndices.delete(res.sectionIndex);
    }

    if (importedIds.length === 0) {
      this.showToast(firstError || '未能插入暂存截图');
      return;
    }

    const ok = await this.commitCourseNoteMutation(currentNote);
    if (!ok) return;

    if (this.callbacks.onConsumeScreenshots) {
      try {
        await this.callbacks.onConsumeScreenshots(importedIds);
      } catch (err) {
        console.warn('[bili-ai-summary] 截图已插入课程总结，但清理暂存记录失败:', err);
      }
    }

    if (lastInserted && importedIds.length === 1) {
      const frameEl = this.bodyEl.querySelector<HTMLElement>(
        `.cn-frame[data-cn-section="${lastInserted.sectionIndex}"][data-cn-block="${lastInserted.blockIndex}"]`
      );
      if (frameEl) {
        this.scrollBodyToElement(frameEl, 'center');
        frameEl.classList.add('is-focused');
        window.setTimeout(() => frameEl.classList.remove('is-focused'), 1600);
      }
      const shortTitle =
        lastInserted.sectionTitle.length > 18
          ? `${lastInserted.sectionTitle.slice(0, 18)}…`
          : lastInserted.sectionTitle;
      this.showToast(`已将截图插入「${shortTitle}」`);
    } else {
      this.showToast(
        firstError
          ? `已插入 ${importedIds.length} 张截图，部分未插入：${firstError}`
          : `已将 ${importedIds.length} 张暂存截图全部插入对应章节`
      );
    }
  }

  private getSavedBookmarkTextsForCurrentVideo(): Set<string> {
    if (!this.context) return new Set();
    const currentVideoKey = getContextVideoKey(this.context);
    return new Set(
      this.bookmarks
        .filter((b) =>
          b.videoKey
            ? b.videoKey === currentVideoKey
            : Boolean(this.context?.bvid && b.bvid === this.context.bvid && b.page === this.context.page)
        )
        .map((b) => b.text)
    );
  }

  private syncCourseNoteReviewCardButtons(): void {
    if (this.viewState.kind !== 'course_note') return;
    const savedTexts = this.getSavedBookmarkTextsForCurrentVideo();
    const hasBookmarkSource = Boolean(this.context);
    const sections = this.viewState.note.sections;
    this.bodyEl.querySelectorAll<HTMLElement>('[data-cn-action="review-card"]').forEach((btn) => {
      const idx = Number(btn.dataset.cnSection);
      const section = sections[idx];
      if (!section) return;
      const isSaved = hasBookmarkSource
        ? savedTexts.has(buildSectionReviewCardText(section))
        : Boolean(section.addedToReviewCards);
      btn.classList.toggle('is-saved', isSaved);
      btn.setAttribute('aria-pressed', String(isSaved));
      btn.textContent = isSaved ? '★ 已加复习卡' : '☆ 复习卡';
      btn.title = isSaved ? '已加入跨视频知识库，再次点击取消收藏' : '将本章要点加入跨视频知识库/复习卡';
    });
  }

  /**
   * 仅在抽屉内部 bodyEl 容器滚动定位目标元素，绝不调用 scrollIntoView 误滚 B 站外层主页面。
   */
  private scrollBodyToElement(target: HTMLElement, align: 'top' | 'center' = 'top'): void {
    if (!this.bodyEl.contains(target)) return;
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const offsetInBody = this.bodyEl.scrollTop + (targetRect.top - bodyRect.top);
    const nextTop =
      align === 'center'
        ? offsetInBody - Math.max(12, (this.bodyEl.clientHeight - targetRect.height) / 2)
        : offsetInBody - 12;
    this.bodyEl.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
  }

  private syncCourseNoteToggleAllButton(): void {
    const sections = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('.cn-section'));
    const hasCollapsed = sections.some((section) => section.classList.contains('is-collapsed'));
    const label = hasCollapsed ? '展开全部章节' : '收起全部章节';
    this.navEarToggleAllBtn.textContent = label;
    this.navEarToggleAllBtn.setAttribute('aria-label', label);
  }

  private syncCourseNoteFollowButton(): void {
    this.navEarFollowBtn.classList.toggle('is-active', this.courseNoteAutoFollow);
    this.navEarFollowBtn.setAttribute('aria-pressed', String(this.courseNoteAutoFollow));
    this.navEarFollowBtn.title = this.courseNoteAutoFollow
      ? '已开启随视频播放自动滚动定位到当前章节，点击关闭'
      : '已关闭自动跟随播放，点击开启';
  }

  private setCourseNoteSectionCollapsed(section: HTMLElement, collapsed: boolean): void {
    section.classList.toggle('is-collapsed', collapsed);
    const idx = Number(section.dataset.cnSection);
    if (Number.isInteger(idx) && idx >= 0) {
      if (collapsed) this.courseNoteCollapsedIndices.add(idx);
      else this.courseNoteCollapsedIndices.delete(idx);
    }
    section.querySelectorAll<HTMLElement>('[data-cn-action="toggle"]').forEach((btn) => {
      btn.setAttribute('aria-expanded', String(!collapsed));
    });
  }

  private clearCourseNotePendingDeleteUi(): void {
    if (this.courseNotePendingDeleteIndex < 0) return;
    this.courseNotePendingDeleteIndex = -1;
    this.bodyEl.querySelectorAll<HTMLElement>('[data-cn-action="delete-section"]').forEach((btn) => {
      btn.classList.remove('is-confirm');
      btn.dataset.cnPending = 'false';
      btn.textContent = '删除';
      btn.title = '删除本章（需二次点击确认）';
    });
  }

  private async commitCourseNoteMutation(
    nextNote: CourseNote,
    opts?: { successToast?: string; focusEditorSection?: number }
  ): Promise<boolean> {
    if (this.viewState.kind !== 'course_note') return false;
    if (this.courseNoteSaving) {
      this.showToast('正在保存上一项改动，请稍候…');
      return false;
    }
    const prevState = this.viewState;
    this.viewState = { ...prevState, note: nextNote };
    this.renderCourseNoteBody(this.viewState, true);
    this.renderFooter();
    if (typeof opts?.focusEditorSection === 'number') {
      const target = this.bodyEl.querySelector<HTMLElement>(
        `.cn-section[data-cn-section="${opts.focusEditorSection}"]`
      );
      if (target) this.scrollBodyToElement(target, 'center');
      const titleInput = this.bodyEl.querySelector<HTMLInputElement>(
        `.cn-section-editor[data-cn-editor-section="${opts.focusEditorSection}"] [data-cn-field="title"]`
      );
      titleInput?.focus();
      titleInput?.select();
    }

    if (this.callbacks.onSaveCourseNote) {
      this.courseNoteSaving = true;
      try {
        const ok = await this.callbacks.onSaveCourseNote(nextNote);
        if (!ok) {
          // 落盘失败时回滚视图，绝不谎报保存成功
          if (this.viewState.kind === 'course_note' && this.viewState.note === nextNote) {
            this.viewState = prevState;
            this.renderCourseNoteBody(prevState, true);
            this.renderFooter();
          }
          return false;
        }
      } finally {
        this.courseNoteSaving = false;
      }
    }
    if (opts?.successToast) {
      this.showToast(opts.successToast);
    }
    return true;
  }

  public getCourseNote(): CourseNote | null {
    return this.viewState.kind === 'course_note' ? this.viewState.note : null;
  }

  private syncCourseNoteHdButtonAndPlaceholders(_note: CourseNote): void {
    const placeholderText = this.courseNoteHydratingFrames
      ? '正在后台提取 720P/1080P 高清板书画面…'
      : '视频板书画面占位';
    this.bodyEl.querySelectorAll<HTMLElement>('.cn-frame-placeholder-title').forEach((el) => {
      el.textContent = placeholderText;
    });
  }

  private patchSingleCourseFrameDom(note: CourseNote, sectionIndex: number, blockIndex: number): boolean {
    const existing = this.bodyEl.querySelector<HTMLElement>(
      `.cn-frame[data-cn-section="${sectionIndex}"][data-cn-block="${blockIndex}"]`
    );
    if (!existing) return false;
    const html = renderSingleCourseNoteFrameHtml(note, sectionIndex, blockIndex, {
      hydratingFrames: this.courseNoteHydratingFrames,
      hdCaptureProgress: this.courseNoteHdProgress
    });
    if (!html) return false;
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const replacement = tpl.content.firstElementChild;
    if (!replacement) return false;
    existing.replaceWith(replacement);
    this.syncCourseNoteHdButtonAndPlaceholders(note);
    return true;
  }

  /**
   * 后台离屏自动填图、静默高清升级或批量高清截帧过程中原地刷新课程总结视图：
   * 优先按 updatedFrame 做单帧 DOM 精准替换（零闪屏、不关闭展开的大纲与反馈表单、不打断悬停工具条）；
   * 若用户正在内联编辑章节，则仅更新内存态暂缓整块重建以防丢失草稿。
   */
  public updateCourseNoteInPlace(
    nextNote: CourseNote,
    opts?: {
      hdProgress?: { done: number; total: number } | null;
      hydratingFrames?: boolean;
      updatedFrame?: { sectionIndex: number; blockIndex: number };
    }
  ): void {
    if (this.viewState.kind !== 'course_note') return;
    if (opts && 'hdProgress' in opts) {
      this.courseNoteHdProgress = opts.hdProgress ?? null;
    }
    if (opts && typeof opts.hydratingFrames === 'boolean') {
      this.courseNoteHydratingFrames = opts.hydratingFrames;
    }
    this.viewState = { ...this.viewState, note: nextNote };
    if (this.activeTab !== 'summary') return;

    if (
      opts?.updatedFrame &&
      this.patchSingleCourseFrameDom(nextNote, opts.updatedFrame.sectionIndex, opts.updatedFrame.blockIndex)
    ) {
      return;
    }
    if (this.courseNoteEditingSectionIndex < 0) {
      const feedbackInput = this.bodyEl.querySelector<HTMLTextAreaElement>('#cn-feedback-text');
      const hasInteractiveFocus = Boolean(
        (feedbackInput && feedbackInput.value.trim().length > 0) ||
          this.bodyEl.querySelector('.cn-outline[open]') ||
          this.bodyEl.querySelector('.cn-feedback[open]')
      );
      if (hasInteractiveFocus) {
        let patchedAny = false;
        nextNote.sections.forEach((sec, si) => {
          sec.blocks.forEach((blk, bi) => {
            if (blk.type === 'video_frame') {
              if (this.patchSingleCourseFrameDom(nextNote, si, bi)) patchedAny = true;
            }
          });
        });
        this.syncCourseNoteHdButtonAndPlaceholders(nextNote);
        if (patchedAny) return;
      }
      this.renderCourseNoteBody(this.viewState, true);
    }
  }

  public setCourseNoteFrameActivity(opts: {
    hdProgress?: { done: number; total: number } | null;
    hydratingFrames?: boolean;
  }): void {
    if ('hdProgress' in opts) this.courseNoteHdProgress = opts.hdProgress ?? null;
    if (typeof opts.hydratingFrames === 'boolean') this.courseNoteHydratingFrames = opts.hydratingFrames;
    if (this.viewState.kind !== 'course_note' || this.activeTab !== 'summary') return;
    if (this.bodyEl.querySelector('.course-note[data-course-note="v1"]')) {
      this.syncCourseNoteHdButtonAndPlaceholders(this.viewState.note);
      return;
    }
    if (this.courseNoteEditingSectionIndex < 0) {
      this.renderCourseNoteBody(this.viewState, true);
    }
  }

  private closeCourseFrameLightbox(): void {
    this.courseFrameLightboxEl?.remove();
    this.courseFrameLightboxEl = null;
  }

  private openCourseFrameLightbox(sectionIndex: number, blockIndex: number): void {
    if (this.viewState.kind !== 'course_note') return;
    const section = this.viewState.note.sections[sectionIndex];
    const block = section?.blocks[blockIndex];
    if (!block || block.type !== 'video_frame' || !block.src) return;
    this.closeCourseFrameLightbox();

    const seconds =
      typeof block.timestampMs === 'number' && Number.isFinite(block.timestampMs)
        ? Math.max(0, Math.round(block.timestampMs / 1000))
        : null;
    const clock = seconds === null ? '' : formatSeconds(seconds);
    const caption = `${clock ? `[${clock}] ` : ''}${block.alt || section.title}`;

    const overlay = document.createElement('div');
    overlay.className = 'cn-lightbox-backdrop';
    overlay.innerHTML = `
      <img class="cn-lightbox-img" src="${escapeHtml(block.src)}" alt="${escapeHtml(caption)}" />
      <div class="cn-lightbox-bar">
        <span>${escapeHtml(caption)}</span>
        ${seconds !== null ? `<button type="button" class="cn-lightbox-btn" data-lb-act="seek">跳至 ${clock}</button>` : ''}
        <button type="button" class="cn-lightbox-btn" data-lb-act="edit">标注/裁剪</button>
        <button type="button" class="cn-lightbox-btn" data-lb-act="close">关闭 (Esc)</button>
      </div>
    `;
    overlay.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      if (!target) return;
      const actBtn = target.closest<HTMLElement>('[data-lb-act]');
      const act = actBtn?.dataset.lbAct;
      if (act === 'seek' && seconds !== null) {
        this.closeCourseFrameLightbox();
        this.callbacks.onSeek(seconds);
      } else if (act === 'edit') {
        this.closeCourseFrameLightbox();
        this.handleCourseFrameEditAction(sectionIndex, blockIndex);
      } else if (act === 'close' || target === overlay) {
        this.closeCourseFrameLightbox();
      }
    });
    this.shadow.appendChild(overlay);
    this.courseFrameLightboxEl = overlay;
  }

  private openPlainImageLightbox(src: string, caption: string): void {
    if (!SAFE_CHAT_IMAGE_DATA_URL.test(src.trim())) return;
    this.closeCourseFrameLightbox();
    const overlay = document.createElement('div');
    overlay.className = 'cn-lightbox-backdrop';
    overlay.innerHTML = `
      <img class="cn-lightbox-img" src="${escapeHtml(src)}" alt="${escapeHtml(caption)}" />
      <div class="cn-lightbox-bar">
        <span>${escapeHtml(caption)}</span>
        <button type="button" class="cn-lightbox-btn" data-lb-act="close">关闭 (Esc)</button>
      </div>
    `;
    overlay.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      if (!target) return;
      const act = target.closest<HTMLElement>('[data-lb-act]')?.dataset.lbAct;
      if (act === 'close' || target === overlay) {
        this.closeCourseFrameLightbox();
      }
    });
    this.shadow.appendChild(overlay);
    this.courseFrameLightboxEl = overlay;
  }

  private async handleCourseFrameCaptureAction(
    sectionIndex: number,
    blockIndex: number | null,
    seekSeconds?: number,
    restoreOriginal = false
  ): Promise<void> {
    if (this.viewState.kind !== 'course_note') return;
    if (!this.callbacks.onCaptureCourseFrame) {
      this.showToast('当前环境暂不支持截取视频画面');
      return;
    }
    this.showToast(
      typeof seekSeconds === 'number'
        ? restoreOriginal
          ? `正在截取 ${formatSeconds(seekSeconds)} 清晰原画…`
          : `正在跳至 ${formatSeconds(seekSeconds)} 截帧…`
        : '正在截取当前视频画面…'
    );
    const frame = await this.callbacks.onCaptureCourseFrame(
      typeof seekSeconds === 'number' ? { seekSeconds, restoreOriginal } : {}
    );
    if (!frame || this.viewState.kind !== 'course_note') return;
    const secFloor = Math.max(0, Math.floor(frame.seconds));
    const res = setCourseNoteVideoFrame(this.viewState.note, sectionIndex, blockIndex, {
      src: frame.src,
      timestampMs: secFloor * 1000,
      alt: '视频截图',
      frameQuality: 'hd'
    });
    if (!res.ok) {
      this.showToast(res.error);
      return;
    }
    await this.commitCourseNoteMutation(res.note, {
      successToast: restoreOriginal
        ? `已升级为 ${frame.label} 原画高清板书`
        : `已填入 ${frame.label} 真实视频画面`
    });
  }

  private handleCourseFrameEditAction(sectionIndex: number, blockIndex: number): void {
    if (this.viewState.kind !== 'course_note') return;
    const section = this.viewState.note.sections[sectionIndex];
    const block = section?.blocks[blockIndex];
    if (!block || block.type !== 'video_frame' || !block.src) return;
    void openScreenshotImageEditor({
      dataUrl: block.src,
      darkTheme: this.root.classList.contains('dark'),
      onSave: (editedDataUrl) => {
        if (this.viewState.kind !== 'course_note') return;
        const res = setCourseNoteVideoFrame(this.viewState.note, sectionIndex, blockIndex, {
          src: editedDataUrl,
          frameQuality: 'hd'
        });
        if (!res.ok) {
          this.showToast(res.error);
          return;
        }
        void this.commitCourseNoteMutation(res.note, {
          successToast: '画面标注与裁剪已保存'
        });
      }
    });
  }

  /** 课程总结的纯本地交互：折叠、大纲、编辑/增删章节、收藏、截帧、标注跳板书、反馈复制。返回是否已处理。 */
  private handleCourseNoteClick(rawTarget: Element): boolean {
    const deleteBtn = rawTarget.closest<HTMLElement>('[data-cn-action="delete-section"]');
    if (!deleteBtn) {
      this.clearCourseNotePendingDeleteUi();
    }

    // 章节右侧时间范围胶囊或正文时间点：仅高亮当前章节并交给外层 [data-seconds] 执行精准跳秒，不触发展开/折叠
    if (rawTarget.closest('[data-seconds]')) {
      const section = rawTarget.closest<HTMLElement>('.cn-section');
      if (section) {
        const idx = Number(section.dataset.cnSection);
        if (Number.isFinite(idx)) {
          this.courseNoteActiveIndex = idx;
          this.courseNoteLastFollowScrolledIndex = idx;
          this.bodyEl.querySelectorAll<HTMLElement>('.cn-section').forEach((el, i) => {
            el.classList.toggle('is-current', i === idx);
          });
          this.bodyEl.querySelectorAll<HTMLElement>('.cn-outline-link').forEach((el, i) => {
            el.classList.toggle('is-active', i === idx);
          });
          section.classList.add('is-focused');
          window.setTimeout(() => section.classList.remove('is-focused'), 1400);
        }
      }
      return false;
    }

    const actionEl = rawTarget.closest<HTMLElement>('[data-cn-action]');
    if (actionEl) {
      const action = actionEl.dataset.cnAction || '';
      if (action === 'toggle') {
        const section = actionEl.closest<HTMLElement>('.cn-section');
        if (section) {
          this.setCourseNoteSectionCollapsed(section, !section.classList.contains('is-collapsed'));
          this.syncCourseNoteToggleAllButton();
          this.syncChromeToScrollPosition();
        }
        return true;
      }
      if (action === 'toggle-all') {
        const sections = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('.cn-section'));
        // 只要存在折叠章节，点击「展开全部章节」就全部展开；全部已展开时点击「收起全部章节」则全部折叠，保证按钮文案与行为一致
        const collapse = !sections.some((section) => section.classList.contains('is-collapsed'));
        sections.forEach((section) => {
          this.setCourseNoteSectionCollapsed(section, collapse);
        });
        this.syncCourseNoteToggleAllButton();
        this.syncChromeToScrollPosition();
        return true;
      }
      if (action === 'expand-all' || action === 'collapse-all') {
        const collapse = action === 'collapse-all';
        this.bodyEl.querySelectorAll<HTMLElement>('.cn-section').forEach((section) => {
          this.setCourseNoteSectionCollapsed(section, collapse);
        });
        this.syncCourseNoteToggleAllButton();
        this.syncChromeToScrollPosition();
        return true;
      }
      if (action === 'toggle-follow') {
        this.courseNoteAutoFollow = !this.courseNoteAutoFollow;
        this.courseNoteUserScrollLockUntil = 0;
        actionEl.classList.toggle('is-active', this.courseNoteAutoFollow);
        actionEl.setAttribute('aria-pressed', String(this.courseNoteAutoFollow));
        actionEl.title = this.courseNoteAutoFollow
          ? '已开启随视频播放自动滚动定位到当前章节，点击关闭'
          : '已关闭自动跟随播放，点击开启';
        this.showToast(this.courseNoteAutoFollow ? '已开启随播放自动滚动当前章节' : '已关闭自动跟随滚动');
        if (this.courseNoteAutoFollow) {
          this.courseNoteLastFollowScrolledIndex = -1;
          this.applyCourseNoteTimeClass(this.lastPlayerTime, true);
        }
        return true;
      }
      if (action === 'toggle-save' && this.viewState.kind === 'course_note') {
        const nextNote = toggleCourseNoteSaved(this.viewState.note);
        void this.commitCourseNoteMutation(nextNote, {
          successToast: nextNote.isSaved ? '已保存至本地课程收藏' : '已取消本地课程收藏'
        });
        return true;
      }
      if (action === 'toggle-delete-block' && this.viewState.kind === 'course_note') {
        const blockIdx = Number(actionEl.dataset.cnBlock);
        const itemEl = actionEl.closest<HTMLElement>(`.cn-editor-block-item[data-cn-block-item="${blockIdx}"]`);
        if (!itemEl) return true;
        const nextDeleted = itemEl.dataset.cnDeleted !== 'true';
        itemEl.dataset.cnDeleted = String(nextDeleted);
        itemEl.classList.toggle('is-deleted', nextDeleted);
        actionEl.textContent = nextDeleted ? '撤销删除' : '删除';
        const textarea = itemEl.querySelector<HTMLTextAreaElement>('textarea[data-cn-block-index]');
        if (textarea) textarea.disabled = nextDeleted;
        const labelInput = itemEl.querySelector<HTMLInputElement>('input[data-cn-board-label]');
        if (labelInput) labelInput.disabled = nextDeleted;
        return true;
      }
      if (action === 'edit-section' && this.viewState.kind === 'course_note') {
        const idx = Number(actionEl.dataset.cnSection);
        if (Number.isInteger(idx) && idx >= 0 && idx < this.viewState.note.sections.length) {
          this.courseNoteEditingSectionIndex = this.courseNoteEditingSectionIndex === idx ? -1 : idx;
          this.courseNoteCollapsedIndices.delete(idx);
          this.renderCourseNoteBody(this.viewState, true);
          this.renderFooter();
          if (this.courseNoteEditingSectionIndex === idx) {
            this.focusCourseNoteSectionEditor(idx);
          }
        }
        return true;
      }
      if (action === 'cancel-edit-section' && this.viewState.kind === 'course_note') {
        this.courseNoteEditingSectionIndex = -1;
        this.renderCourseNoteBody(this.viewState, true);
        this.renderFooter();
        return true;
      }
      if (action === 'save-edit-section' && this.viewState.kind === 'course_note') {
        const idx = Number(actionEl.dataset.cnSection);
        const editor = this.bodyEl.querySelector<HTMLElement>(
          `.cn-section-editor[data-cn-editor-section="${idx}"]`
        );
        if (!editor) return true;
        const title = editor.querySelector<HTMLInputElement>('[data-cn-field="title"]')?.value ?? '';
        const level = Number(editor.querySelector<HTMLSelectElement>('[data-cn-field="level"]')?.value ?? '1');
        const timeText = editor.querySelector<HTMLInputElement>('[data-cn-field="time"]')?.value ?? '';
        const appendText = editor.querySelector<HTMLTextAreaElement>('[data-cn-field="append"]')?.value ?? '';
        const blockEdits: CourseNoteBlockEdit[] = Array.from(
          editor.querySelectorAll<HTMLElement>('.cn-editor-block-item[data-cn-block-item]')
        ).map((itemEl) => {
          const bIdx = Number(itemEl.dataset.cnBlockItem);
          const deleted = itemEl.dataset.cnDeleted === 'true';
          const textEl = itemEl.querySelector<HTMLTextAreaElement>('textarea[data-cn-block-index]');
          const labelEl = itemEl.querySelector<HTMLInputElement>('input[data-cn-board-label]');
          return {
            blockIndex: bIdx,
            deleted,
            ...(textEl ? { text: textEl.value } : {}),
            ...(labelEl ? { label: labelEl.value } : {})
          };
        });
        const res = updateCourseNoteSection(this.viewState.note, idx, {
          title,
          level,
          timeText: timeText.trim() ? timeText : null,
          blockEdits,
          appendParagraphText: appendText
        });
        if (!res.ok) {
          this.showToast(res.error);
          return true;
        }
        this.courseNoteEditingSectionIndex = -1;
        void this.commitCourseNoteMutation(res.note, {
          successToast: '本章修改已保存（历史、导图与进度节点已同步）'
        });
        return true;
      }
      if (action === 'add-subsection' && this.viewState.kind === 'course_note') {
        const idx = Number(actionEl.dataset.cnSection);
        const added = addCourseNoteSubsection(this.viewState.note, idx);
        if (!added) {
          this.showToast('已达单篇课程总结最多 40 节上限');
          return true;
        }
        // 位移大于等于插入位置的折叠记录，保证其余章节折叠状态不错位
        const shifted = new Set<number>();
        this.courseNoteCollapsedIndices.forEach((ci) => {
          shifted.add(ci >= added.insertedIndex ? ci + 1 : ci);
        });
        this.courseNoteCollapsedIndices = shifted;
        if (this.courseNoteActiveIndex >= added.insertedIndex) this.courseNoteActiveIndex += 1;
        if (this.courseNoteLastFollowScrolledIndex >= added.insertedIndex) this.courseNoteLastFollowScrolledIndex += 1;
        this.courseNoteEditingSectionIndex = added.insertedIndex;
        void this.commitCourseNoteMutation(added.note, {
          successToast: '已新建子章节，可直接命名并补充要点',
          focusEditorSection: added.insertedIndex
        });
        return true;
      }
      if (action === 'delete-section' && this.viewState.kind === 'course_note') {
        const idx = Number(actionEl.dataset.cnSection);
        if (this.viewState.note.sections.length <= 1) {
          this.showToast('至少需要保留 1 个章节');
          return true;
        }
        if (this.courseNotePendingDeleteIndex !== idx) {
          this.clearCourseNotePendingDeleteUi();
          this.courseNotePendingDeleteIndex = idx;
          actionEl.classList.add('is-confirm');
          actionEl.dataset.cnPending = 'true';
          actionEl.textContent = '确认删除？';
          actionEl.title = '再次点击确认删除本章';
          return true;
        }
        const deleted = deleteCourseNoteSection(this.viewState.note, idx);
        this.courseNotePendingDeleteIndex = -1;
        if (!deleted) return true;
        const shifted = new Set<number>();
        this.courseNoteCollapsedIndices.forEach((ci) => {
          if (ci < idx) shifted.add(ci);
          else if (ci > idx) shifted.add(ci - 1);
        });
        this.courseNoteCollapsedIndices = shifted;
        if (this.courseNoteEditingSectionIndex === idx) this.courseNoteEditingSectionIndex = -1;
        else if (this.courseNoteEditingSectionIndex > idx) this.courseNoteEditingSectionIndex -= 1;
        if (this.courseNoteActiveIndex === idx) this.courseNoteActiveIndex = -1;
        else if (this.courseNoteActiveIndex > idx) this.courseNoteActiveIndex -= 1;
        if (this.courseNoteLastFollowScrolledIndex === idx) this.courseNoteLastFollowScrolledIndex = -1;
        else if (this.courseNoteLastFollowScrolledIndex > idx) this.courseNoteLastFollowScrolledIndex -= 1;
        void this.commitCourseNoteMutation(deleted, {
          successToast: '已删除该章节并同步保存'
        });
        return true;
      }
      if (action === 'review-card' && this.viewState.kind === 'course_note') {
        const idx = Number(actionEl.dataset.cnSection);
        const section = this.viewState.note.sections[idx];
        if (!section) return true;
        const cardText = buildSectionReviewCardText(section);
        const wasSaved = this.context
          ? this.getSavedBookmarkTextsForCurrentVideo().has(cardText)
          : Boolean(section.addedToReviewCards);
        const willBeSaved = !wasSaved;
        if (cardText) {
          const visibleTime = shouldDisplayCourseNoteSectionTime(section) ? section.time : undefined;
          this.callbacks.onAddBookmark({
            text: cardText,
            seconds: visibleTime?.startSeconds,
            timeLabel: visibleTime?.start
          });
        }
        const nextNote = cloneCourseNote(this.viewState.note);
        if (willBeSaved) {
          nextNote.sections[idx].addedToReviewCards = true;
        } else {
          delete nextNote.sections[idx].addedToReviewCards;
        }
        // 不传重复 toast，统一由 onAddBookmark 给出「已收藏到跨视频知识库」或「已取消收藏」
        void this.commitCourseNoteMutation(nextNote);
        return true;
      }
      if (action === 'hd-capture-all') {
        this.callbacks.onBatchCaptureCourseFrames?.();
        return true;
      }
      if (action === 'import-shot' && this.viewState.kind === 'course_note') {
        const shotId = actionEl.dataset.shotId;
        if (shotId) {
          void this.importLegacyScreenshotsToCourseNote([shotId]);
        }
        return true;
      }
      if (action === 'import-all-shots' && this.viewState.kind === 'course_note') {
        const ids = this.screenshots.map((s) => s.id);
        if (ids.length > 0) {
          void this.importLegacyScreenshotsToCourseNote(ids);
        }
        return true;
      }
      if (action === 'zoom-frame') {
        const idx = Number(actionEl.dataset.cnSection);
        const blockIdx = Number(actionEl.dataset.cnBlock);
        if (Number.isInteger(idx) && Number.isInteger(blockIdx)) {
          this.openCourseFrameLightbox(idx, blockIdx);
        }
        return true;
      }
      if (action === 'hd-capture-frame') {
        const idx = Number(actionEl.dataset.cnSection);
        const blockIdx = Number(actionEl.dataset.cnBlock);
        const rawSec = (actionEl.dataset.cnSeconds ?? '').trim();
        const sec = rawSec !== '' ? Number(rawSec) : undefined;
        if (Number.isInteger(idx) && Number.isInteger(blockIdx)) {
          void this.handleCourseFrameCaptureAction(
            idx,
            blockIdx,
            typeof sec === 'number' && Number.isFinite(sec) ? sec : undefined,
            typeof sec === 'number' && Number.isFinite(sec)
          );
        }
        return true;
      }
      if (action === 'insert-frame') {
        const idx = Number(actionEl.dataset.cnSection);
        if (Number.isInteger(idx)) {
          void this.handleCourseFrameCaptureAction(idx, null);
        }
        return true;
      }
      if (action === 'capture-frame') {
        const idx = Number(actionEl.dataset.cnSection);
        const blockIdx = Number(actionEl.dataset.cnBlock);
        if (Number.isInteger(idx) && Number.isInteger(blockIdx)) {
          void this.handleCourseFrameCaptureAction(idx, blockIdx);
        }
        return true;
      }
      if (action === 'seek-capture-frame') {
        const idx = Number(actionEl.dataset.cnSection);
        const blockIdx = Number(actionEl.dataset.cnBlock);
        const sec = Number(actionEl.dataset.cnSeconds);
        if (Number.isInteger(idx) && Number.isInteger(blockIdx) && Number.isFinite(sec)) {
          void this.handleCourseFrameCaptureAction(idx, blockIdx, sec);
        }
        return true;
      }
      if (action === 'edit-frame') {
        const idx = Number(actionEl.dataset.cnSection);
        const blockIdx = Number(actionEl.dataset.cnBlock);
        if (Number.isInteger(idx) && Number.isInteger(blockIdx)) {
          this.handleCourseFrameEditAction(idx, blockIdx);
        }
        return true;
      }
      if (action === 'clear-frame' && this.viewState.kind === 'course_note') {
        const idx = Number(actionEl.dataset.cnSection);
        const blockIdx = Number(actionEl.dataset.cnBlock);
        const nextNote = clearCourseNoteVideoFrame(this.viewState.note, idx, blockIdx);
        if (nextNote) {
          void this.commitCourseNoteMutation(nextNote, {
            successToast: '已移除该画面截图'
          });
        }
        return true;
      }
      if (action === 'outline') {
        const idx = Number(actionEl.dataset.cnIndex);
        const target = this.bodyEl.querySelector<HTMLElement>(`.cn-section[data-cn-section="${idx}"]`);
        if (target) {
          this.setCourseNoteSectionCollapsed(target, false);
          this.syncCourseNoteToggleAllButton();
          this.scrollBodyToElement(target, 'center');
          target.classList.add('is-focused');
          window.setTimeout(() => target.classList.remove('is-focused'), 1400);
        }
        return true;
      }
      if (action === 'feedback-cancel') {
        const details = actionEl.closest<HTMLDetailsElement>('.cn-feedback');
        if (details) details.open = false;
        return true;
      }
      if (action === 'feedback-submit') {
        const form = actionEl.closest<HTMLElement>('.cn-feedback-form');
        const ta = form?.querySelector<HTMLTextAreaElement>('.cn-feedback-text');
        if (!ta || !ta.value.trim()) {
          this.showToast('请先描述遇到的问题');
          return true;
        }
        void navigator.clipboard?.writeText(ta.value.trim()).catch(() => undefined);
        const status = form?.querySelector<HTMLElement>('.cn-feedback-status');
        if (status) status.hidden = false;
        this.showToast('反馈内容已复制到剪贴板（本地复制）');
        return true;
      }
    }

    // 兜底：点击章节标题栏任意空白区域或「当前片段」标签也直接展开/收起，无需瞄准序号数字
    const sectionHead = rawTarget.closest<HTMLElement>('.cn-section-head');
    if (sectionHead) {
      const section = sectionHead.closest<HTMLElement>('.cn-section');
      if (section) {
        this.setCourseNoteSectionCollapsed(section, !section.classList.contains('is-collapsed'));
        this.syncCourseNoteToggleAllButton();
      }
      return true;
    }

    const annotation = rawTarget.closest<HTMLElement>('[data-cn-annotation]');
    if (annotation) {
      const id = annotation.dataset.cnAnnotation || '';
      const secAttr = annotation.dataset.cnSection;
      const boards = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('.cn-board'));
      const board =
        boards.find((b) => b.dataset.cnBoardId === id && (!secAttr || b.dataset.cnSection === secAttr)) ??
        boards.find((b) => b.dataset.cnBoardId === id);
      if (board) {
        const parentSection = board.closest<HTMLElement>('.cn-section');
        if (parentSection) {
          this.setCourseNoteSectionCollapsed(parentSection, false);
          this.syncCourseNoteToggleAllButton();
        }
        this.scrollBodyToElement(board, 'center');
        board.classList.add('is-highlighted');
        window.setTimeout(() => board.classList.remove('is-highlighted'), 1500);
      }
      return true;
    }
    return false;
  }

  public showToast(text: string): void {
    this.toastEl.textContent = text;
    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
      this.toastTimer = null;
    }, 2200);
  }

  /** 切换模式/配置会重新请求模型，已有结果或正在生成时必须由用户明确确认，避免静默重复扣费。 */
  private hasRegenerableResult(): boolean {
    return ['loading', 'streaming', 'done', 'error', 'course_note'].includes(this.viewState.kind);
  }

  public dismissCourseFrameLightbox(): boolean {
    if (!this.courseFrameLightboxEl) return false;
    this.closeCourseFrameLightbox();
    return true;
  }

  public destroy(): void {
    this.closeCourseFrameLightbox();
    this.clearChromeHoverHideTimer();
    if (this.tocFlashTimer !== null) {
      window.clearTimeout(this.tocFlashTimer);
      this.tocFlashTimer = null;
    }
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    for (const timer of this.noteDebounceTimers.values()) {
      window.clearTimeout(timer);
    }
    this.noteDebounceTimers.clear();
    document.removeEventListener('selectionchange', this.onSelectionChangeBound);
    try {
      this.shadow.removeEventListener('selectionchange', this.onSelectionChangeBound);
    } catch {
      // 忽略旧浏览器不支持 shadow selectionchange
    }
    window.removeEventListener('resize', this.onWindowResizeBound);
    this.chatImageFileInput.remove();
    this.host.remove();
  }

  private clampWidth(width: number): number {
    const viewportMax = Math.max(MIN_DRAWER_WIDTH, Math.floor(window.innerWidth * 0.94));
    const maxAllowed = Math.min(MAX_DRAWER_WIDTH, viewportMax);
    return Math.round(Math.max(MIN_DRAWER_WIDTH, Math.min(maxAllowed, width)));
  }

  private clampFloatRect(rect: DrawerFloatRect): DrawerFloatRect {
    const maxHeight = Math.max(MIN_FLOAT_HEIGHT, window.innerHeight - 12);
    const height = Math.round(Math.max(MIN_FLOAT_HEIGHT, Math.min(maxHeight, rect.height)));
    const maxLeft = Math.max(0, window.innerWidth - this.drawerWidth);
    const maxTop = Math.max(0, window.innerHeight - Math.min(height, 72));
    const left = Math.round(Math.max(0, Math.min(maxLeft, rect.left)));
    const top = Math.round(Math.max(0, Math.min(maxTop, rect.top)));
    return { left, top, height };
  }

  private syncNavEarPlacement(): void {
    const panelLeft = this.floatRect
      ? this.floatRect.left
      : Math.max(0, window.innerWidth - this.drawerWidth);
    const panelRight = panelLeft + this.drawerWidth;
    const rightSpace = Math.max(0, window.innerWidth - panelRight);

    // 三段自适应：默认挂左上角外沿 -> 靠左贴边时翻到右上角外沿（零挡顶栏） -> 仅极窄小窗退回面板内侧左下安全位
    const earFlipRight = panelLeft < 116 && rightSpace >= 116;
    const earInside = panelLeft < 116 && rightSpace < 116;
    this.root.classList.toggle('ear-flip-right', earFlipRight);
    this.root.classList.toggle('ear-inside', earInside);

    const popFlipRight = panelLeft < 300 && rightSpace >= 300;
    const popInside = panelLeft < 300 && rightSpace < 300;
    this.root.classList.toggle('ear-pop-flip-right', popFlipRight);
    this.root.classList.toggle('ear-pop-inside', popInside);
  }

  private syncNavEarState(): void {
    if (!this.isOpen || this.activeTab !== 'summary' || this.isEditingSummary) {
      this.navPopoverMode = 'none';
      this.navEarStackEl.classList.remove('visible');
      this.navEarBtn.classList.remove('visible');
      this.navEarFollowBtn.classList.remove('visible');
      this.navEarToggleAllBtn.classList.remove('visible');
      this.root.classList.remove('ear-has-course-tools');
      this.closeTocPopover();
      return;
    }

    if (this.viewState.kind === 'course_note' && this.viewState.note.sections.length > 0) {
      const note = this.viewState.note;
      const sig = note.sections.map((s, i) => `${i}:${s.level}:${s.title}:${s.time?.start || ''}`).join('|');
      this.navEarLabel.textContent = '大纲';
      this.navEarBtn.setAttribute('aria-label', '打开课程章节大纲');
      this.navEarBtn.title = '打开课程章节大纲（常驻左上角，随时跳转）';
      this.navEarStackEl.classList.add('visible');
      this.navEarBtn.classList.add('visible');
      this.navEarFollowBtn.classList.add('visible');
      this.navEarToggleAllBtn.classList.add('visible');
      this.root.classList.add('ear-has-course-tools');
      this.syncCourseNoteFollowButton();
      this.syncCourseNoteToggleAllButton();
      if (this.navPopoverMode !== 'course_note' || sig !== this.courseNoteOutlineSig) {
        this.navPopoverMode = 'course_note';
        this.courseNoteOutlineSig = sig;
        this.navPopoverEl.innerHTML = renderCourseNoteOutlineListHtml(note);
      }
      this.navPopoverEl.querySelectorAll<HTMLElement>('.cn-outline-link').forEach((el, i) => {
        el.classList.toggle('is-active', i === this.courseNoteActiveIndex);
      });
      this.syncNavEarPlacement();
      return;
    }

    if (this.tocItems.length > 0) {
      this.navEarLabel.textContent = `目录 (${this.tocItems.length})`;
      this.navEarBtn.setAttribute('aria-label', `打开总结章节目录（共 ${this.tocItems.length} 节）`);
      this.navEarBtn.title = '打开总结章节目录（常驻左上角，随时跳转）';
      this.navEarStackEl.classList.add('visible');
      this.navEarBtn.classList.add('visible');
      this.navEarFollowBtn.classList.remove('visible');
      this.navEarToggleAllBtn.classList.remove('visible');
      this.root.classList.remove('ear-has-course-tools');
      if (this.navPopoverMode !== 'toc') {
        this.navPopoverMode = 'toc';
        this.renderNavPopoverTocHtml();
      }
      this.syncNavEarPlacement();
      return;
    }

    this.navPopoverMode = 'none';
    this.navEarStackEl.classList.remove('visible');
    this.navEarBtn.classList.remove('visible');
    this.navEarFollowBtn.classList.remove('visible');
    this.navEarToggleAllBtn.classList.remove('visible');
    this.root.classList.remove('ear-has-course-tools');
    this.closeTocPopover();
  }

  private renderNavPopoverTocHtml(): void {
    const popRows = this.tocItems
      .map(
        (item) => `
          <button type="button" class="toc-item depth-${item.depth}" data-toc-id="${escapeHtml(item.id)}" role="menuitem" title="${escapeHtml(item.text)}">
            <span class="toc-item-dot" aria-hidden="true"></span>
            <span class="toc-item-label">${escapeHtml(item.text)}</span>
          </button>
        `
      )
      .join('');
    this.navPopoverEl.innerHTML = `
      <div class="toc-popover-head">
        <span>总结章节目录（共 ${this.tocItems.length} 节）</span>
        <span>点击直达</span>
      </div>
      ${popRows}
    `;
  }

  private applyFloatRect(rect: DrawerFloatRect): void {
    const clamped = this.clampFloatRect(rect);
    this.floatRect = clamped;
    this.root.classList.add('floating');
    this.root.style.left = `${clamped.left}px`;
    this.root.style.top = `${clamped.top}px`;
    this.root.style.right = 'auto';
    this.root.style.height = `${clamped.height}px`;
    this.resizeBadge.textContent = `${this.drawerWidth}×${clamped.height}`;
    this.syncNavEarPlacement();
  }

  private dockToRight(commit: boolean, notify = false): void {
    const wasFloating = this.floatRect !== null || this.root.classList.contains('floating');
    this.floatRect = null;
    this.root.classList.remove('floating', 'dragging');
    this.root.style.left = '';
    this.root.style.top = '';
    this.root.style.right = '';
    this.root.style.height = '';
    this.resizeBadge.textContent = `${this.drawerWidth}px`;
    if (commit && wasFloating) {
      this.callbacks.onFloatCommit?.(null);
    }
    if (notify && wasFloating) {
      this.showToast('已停靠回右侧边栏');
    }
    this.syncNavEarPlacement();
  }

  private applyWidth(width: number): void {
    const clamped = this.clampWidth(width);
    const isWide = clamped >= 560;
    this.drawerWidth = clamped;
    this.root.style.width = `${clamped}px`;
    this.resizeBadge.textContent = this.floatRect ? `${clamped}×${this.floatRect.height}` : `${clamped}px`;
    this.expandBtn.title = isWide ? '恢复默认宽度 (440px)' : '切换宽屏视图 (640px)';
    const nextIcon = isWide ? 'collapse' : 'expand';
    if (this.expandBtn.dataset.icon !== nextIcon) {
      this.expandBtn.dataset.icon = nextIcon;
      this.expandBtn.innerHTML = isWide ? COLLAPSE_ICON_SVG : EXPAND_ICON_SVG;
    }
    if (this.floatRect) {
      this.applyFloatRect(this.floatRect);
    } else {
      this.syncNavEarPlacement();
    }
  }

  private updateChatBarVisibility(): void {
    const canChat =
      this.activeTab === 'summary' &&
      (this.viewState.kind === 'done' || this.viewState.kind === 'course_note') &&
      !this.isEditingSummary &&
      this.context !== null &&
      this.specialReport === null;
    this.chatBarEl.style.display = canChat && !this.floatingChatEnabled ? 'flex' : 'none';
    const busy = this.chatStreamingText !== null;
    this.chatSendBtn.disabled = busy;
    this.chatImgBtn.disabled = busy;
    this.chatSendBtn.textContent = busy ? '回答中…' : '追问';
  }

  private clearPendingChatImages(): void {
    this.pendingChatImages = [];
    this.chatImageEditGeneration += 1;
    this.renderPendingChatImages();
  }

  private renderPendingChatImages(): void {
    const count = this.pendingChatImages.length;
    this.chatImgBtn.classList.toggle('has-images', count > 0);
    if (count > 0) {
      this.chatImgBadgeEl.hidden = false;
      this.chatImgBadgeEl.textContent = String(count);
    } else {
      this.chatImgBadgeEl.hidden = true;
      this.chatImgBadgeEl.textContent = '0';
    }
    if (count === 0) {
      this.chatAttachmentsEl.hidden = true;
      this.chatAttachmentsEl.innerHTML = '';
      return;
    }
    this.chatAttachmentsEl.hidden = false;
    this.chatAttachmentsEl.innerHTML = this.pendingChatImages
      .map(
        (src, idx) => `
          <div class="chat-attach-item" data-chat-img-idx="${idx}">
            <img
              class="chat-attach-thumb"
              src="${escapeHtml(src)}"
              alt="待发送图片 ${idx + 1}"
              data-chat-img-act="edit"
              data-chat-img-idx="${idx}"
              title="点击编辑、标注或裁剪图片"
            />
            <button
              type="button"
              class="chat-attach-remove"
              data-chat-img-act="remove"
              data-chat-img-idx="${idx}"
              title="移除此图片"
              aria-label="移除图片 ${idx + 1}"
            >×</button>
            <button
              type="button"
              class="chat-attach-edit"
              data-chat-img-act="edit"
              data-chat-img-idx="${idx}"
              title="裁剪、翻转、画笔标注或马赛克"
            >编辑</button>
          </div>
        `
      )
      .join('');
  }

  private async compressChatImageFile(file: File): Promise<string> {
    const mimeOk =
      /^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(file.type) ||
      (file.type === '' && /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name));
    if (!mimeOk) {
      throw new Error('仅支持 PNG、JPG、WebP、GIF 或 BMP 位图图片');
    }
    if (file.size > CHAT_IMAGE_MAX_BYTES) {
      throw new Error('图片体积过大（上限 15MB），请先裁剪或压缩');
    }
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('无法解码所选图片'));
        el.src = objectUrl;
      });
      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;
      if (!srcW || !srcH) {
        throw new Error('图片尺寸无效');
      }
      const scale = Math.min(1, CHAT_IMAGE_MAX_EDGE / Math.max(srcW, srcH));
      const dstW = Math.max(1, Math.round(srcW * scale));
      const dstH = Math.max(1, Math.round(srcH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = dstW;
      canvas.height = dstH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('无法初始化画布来压缩图片');
      }
      // 透明 PNG/WebP 填充白底，防止转 JPEG 时变成黑底
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, dstW, dstH);
      ctx.drawImage(img, 0, 0, dstW, dstH);
      const dataUrl = canvas.toDataURL('image/jpeg', CHAT_IMAGE_QUALITY);
      if (!SAFE_CHAT_IMAGE_DATA_URL.test(dataUrl)) {
        throw new Error('图片编码失败，请换一张图片重试');
      }
      return dataUrl;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private async appendChatImageFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    const startGen = this.chatImageEditGeneration;
    const remaining = MAX_CHAT_IMAGES_PER_TURN - this.pendingChatImages.length;
    if (remaining <= 0) {
      this.showToast(`每轮追问最多添加 ${MAX_CHAT_IMAGES_PER_TURN} 张图片`);
      return;
    }
    const targetFiles = files.slice(0, remaining);
    let added = 0;
    let firstError = '';
    for (const file of targetFiles) {
      try {
        const dataUrl = await this.compressChatImageFile(file);
        if (this.chatImageEditGeneration !== startGen) return;
        if (this.pendingChatImages.length >= MAX_CHAT_IMAGES_PER_TURN) break;
        this.pendingChatImages.push(dataUrl);
        added += 1;
      } catch (err) {
        if (!firstError) {
          firstError = err instanceof Error ? err.message : String(err);
        }
      }
    }
    if (added > 0) {
      this.renderPendingChatImages();
      if (files.length > remaining) {
        this.showToast(`已添加 ${added} 张图片（单轮上限 ${MAX_CHAT_IMAGES_PER_TURN} 张，点击可编辑）`);
      } else {
        this.showToast(`已添加 ${added} 张图片，点击缩略图或「编辑」可标注裁剪`);
      }
    } else if (firstError) {
      this.showToast(firstError);
    }
  }

  private openChatImageEditor(index: number): void {
    const src = this.pendingChatImages[index];
    if (!src) return;
    const gen = this.chatImageEditGeneration;
    void openScreenshotImageEditor({
      dataUrl: src,
      darkTheme: this.isDark,
      saveLabel: '保存图片',
      onSave: (nextDataUrl) => {
        if (this.chatImageEditGeneration !== gen || this.pendingChatImages[index] !== src) return;
        if (!SAFE_CHAT_IMAGE_DATA_URL.test(nextDataUrl)) {
          this.showToast('编辑结果格式无效，未保存');
          return;
        }
        this.pendingChatImages[index] = nextDataUrl;
        this.renderPendingChatImages();
        this.showToast('图片编辑已应用');
      }
    });
  }

  private computeShotsSignature(shots: ScreenshotNote[]): string {
    return shots.map((s) => `${s.id}|${s.label}|${s.dataUrl.length}|${s.dataUrl.slice(-32)}`).join('~');
  }

  private hasEditableFocus(): boolean {
    const active = this.shadow.activeElement;
    return (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement ||
      (active instanceof HTMLElement && active.isContentEditable)
    );
  }

  private hasTextSelectionIn(container: HTMLElement | null): boolean {
    if (!container) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (container.contains(range.startContainer) || container.contains(range.endContainer)) return true;
    }
    return false;
  }

  private currentEditKey(): string {
    if (this.specialReport) return `report:${this.specialReport.kind}:${this.specialReport.title}`;
    return getContextVideoKey(this.context);
  }

  private liveEditDraft(): string {
    const ta = this.bodyEl.querySelector<HTMLTextAreaElement>('#summary-editor-textarea');
    return ta ? ta.value : this.editDraftMarkdown;
  }

  private stashCurrentDraftIfDirty(): void {
    if (!this.isEditingSummary || !this.editDraftVideoKey) return;
    const live = this.liveEditDraft();
    if (live.trim() && live !== this.editBaselineMarkdown) {
      this.stashedEditDrafts.set(this.editDraftVideoKey, { draft: live, baseline: this.editBaselineMarkdown });
    } else {
      this.stashedEditDrafts.delete(this.editDraftVideoKey);
    }
  }

  private dropStashedDraft(): void {
    if (this.editDraftVideoKey) this.stashedEditDrafts.delete(this.editDraftVideoKey);
  }

  /** 切回某视频/专题且存在未保存草稿时，自动恢复编辑态并提示，避免切换后静默丢字。 */
  private maybeRestoreStashedDraft(): void {
    if (this.isEditingSummary || this.viewState.kind !== 'done' || this.activeTab !== 'summary') return;
    const key = this.currentEditKey();
    if (!key) return;
    const stashed = this.stashedEditDrafts.get(key);
    if (!stashed) return;
    this.stashedEditDrafts.delete(key);
    this.isEditingSummary = true;
    this.editDraftMarkdown = stashed.draft;
    this.editBaselineMarkdown = stashed.baseline;
    this.editDraftVideoKey = key;
    this.showToast('已恢复上次未保存的编辑草稿，请保存或取消');
  }

  private tryFlushPendingScreenshots(): void {
    if (!this.pendingScreenshotsDirty) return;
    if (this.activeTab !== 'summary' || this.viewState.kind !== 'done' || this.isEditingSummary) return;
    if (this.hasEditableFocus()) return;
    this.pendingScreenshotsDirty = false;
    this.renderBody();
  }

  /** 流式/追问期间若用户正在拖选文字，延迟替换 DOM；选区释放后自动补齐最新内容。 */
  private onSelectionChangeBound = (): void => {
    if (this.streamingUpdateDeferred) {
      const mdContainer = this.bodyEl.querySelector<HTMLElement>('#streaming-md-body');
      if (!this.hasTextSelectionIn(mdContainer)) {
        this.streamingUpdateDeferred = false;
        if (this.viewState.kind === 'streaming' && this.activeTab === 'summary') {
          this.updateStreamingContent();
        }
      }
    }
    if (this.chatRenderDeferred) {
      const host = this.bodyEl.querySelector<HTMLElement>('#drawer-chat-section-host');
      if (!this.hasTextSelectionIn(host)) {
        this.chatRenderDeferred = false;
        if (this.activeTab === 'summary' && this.viewState.kind === 'done' && !this.isEditingSummary) {
          this.renderChatSectionOnly();
        }
      }
    }
    if (this.pendingScreenshotsDirty) {
      this.tryFlushPendingScreenshots();
    }
  };

  private bindStaticEvents(): void {
    // 阻断 Shadow DOM 内输入框/编辑器按键冒泡到 B 站全局播放器快捷键（Space/F/M/方向键）
    const isolateEditableKeyEvents = (e: KeyboardEvent) => {
      const active = this.shadow.activeElement;
      const isEditable =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement;
      if (!isEditable) return;
      if (e.key === 'Escape') return;
      if (e.altKey && e.key.toLowerCase() === 's') return;
      e.stopPropagation();
    };
    this.root.addEventListener('keydown', isolateEditableKeyEvents);
    this.root.addEventListener('keyup', isolateEditableKeyEvents);
    this.root.addEventListener('keypress', isolateEditableKeyEvents);

    this.root.querySelector('#drawer-close-btn')?.addEventListener('click', () => {
      this.closeTocPopover();
      this.callbacks.onClose();
    });

    // 抽屉左上角外沿常驻「大纲 / 目录」侧耳按钮与浮层交互
    this.navEarBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.syncNavEarState();
      if (this.navPopoverMode === 'none') return;
      this.syncNavEarPlacement();
      this.tocPopoverOpen = !this.tocPopoverOpen;
      this.navPopoverEl.classList.toggle('open', this.tocPopoverOpen);
      this.navEarBtn.classList.toggle('open', this.tocPopoverOpen);
      this.navEarBtn.setAttribute('aria-expanded', String(this.tocPopoverOpen));
      if (this.tocPopoverOpen) {
        if (this.navPopoverMode === 'toc') {
          this.syncActiveTocVisuals();
        } else {
          this.navPopoverEl.querySelectorAll<HTMLElement>('.cn-outline-link').forEach((el, i) => {
            el.classList.toggle('is-active', i === this.courseNoteActiveIndex);
          });
        }
      }
    });

    this.navEarFollowBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.viewState.kind !== 'course_note') return;
      this.courseNoteAutoFollow = !this.courseNoteAutoFollow;
      this.courseNoteUserScrollLockUntil = 0;
      this.syncCourseNoteFollowButton();
      this.showToast(this.courseNoteAutoFollow ? '已开启随播放自动滚动当前章节' : '已关闭自动跟随滚动');
      if (this.courseNoteAutoFollow) {
        this.courseNoteLastFollowScrolledIndex = -1;
        this.applyCourseNoteTimeClass(this.lastPlayerTime, true);
      }
    });

    this.navEarToggleAllBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.viewState.kind !== 'course_note') return;
      const sections = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('.cn-section'));
      const collapse = !sections.some((section) => section.classList.contains('is-collapsed'));
      sections.forEach((section) => {
        this.setCourseNoteSectionCollapsed(section, collapse);
      });
      this.syncCourseNoteToggleAllButton();
      this.syncChromeToScrollPosition();
    });

    const handleTocJumpClick = (e: MouseEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const outlineBtn = targetEl?.closest<HTMLButtonElement>('button[data-cn-action="outline"]');
      if (outlineBtn) {
        const idx = Number(outlineBtn.dataset.cnIndex);
        this.closeTocPopover();
        if (Number.isInteger(idx) && idx >= 0) {
          this.focusCourseNoteSection(idx);
        }
        return;
      }
      const btn = targetEl?.closest<HTMLButtonElement>('button[data-toc-id]');
      if (!btn) return;
      const tocId = btn.dataset.tocId;
      if (!tocId) return;
      this.jumpToTocSection(tocId);
    };
    this.navPopoverEl.addEventListener('click', handleTocJumpClick);

    this.tocTopBtn.addEventListener('click', () => {
      this.closeTocPopover();
      this.closeFooterMore();
      this.tocJumpLockUntil = 0;
      // 回顶是用户明确的“离开当前阅读位置”动作：自动隐藏模式下先把顶栏
      // 无补偿展开，避免首帧向上滚动触发锚点补偿而取消平滑回顶。
      // 手动固定隐藏模式保持原样，只滚正文，不擅自唤出顶栏。
      if (this.chromeCollapsed && !this.chromeManualHidden) {
        this.setChromeCollapsed(false, true, false);
      }
      this.bodyEl.scrollTo({ top: 0, behavior: 'smooth' });
    });

    this.root.addEventListener('click', (e) => {
      const target = e.target as Node | null;
      if (this.tocPopoverOpen) {
        if (!(target && (this.navEarStackEl.contains(target) || this.navPopoverEl.contains(target)))) {
          this.closeTocPopover();
        }
      }
      if (this.footerMoreOpen) {
        const moreWrap = this.footerActions.querySelector<HTMLElement>('#drawer-footer-more-wrap');
        if (!(target && moreWrap?.contains(target))) {
          this.closeFooterMore();
        }
      }
      if (this.modeMenuOpen && !(target && this.modeControlEl.contains(target))) {
        this.closeModeMenu(false);
      }
    });

    this.bodyEl.addEventListener(
      'scroll',
      () => {
        this.updateChromeOnBodyScroll();
        this.hideChatTurnTip();
        if (this.tocScrollRafPending) return;
        this.tocScrollRafPending = true;
        window.requestAnimationFrame(() => {
          this.tocScrollRafPending = false;
          this.updateTocScrollState();
          this.updateChatTurnRailActive();
        });
      },
      { passive: true }
    );

    // 顶部工具区自动收起：向下阅读时让出空间；向上滚动、指针靠近顶部或键盘聚焦时恢复。
    // 指针停留在工具区（或目录/模式弹层）内时始终视为展开，离开后若仍在深处再延迟收起，避免与悬停冲突。
    this.root.addEventListener('pointerover', (e) => this.handleChromePointerOver(e));
    this.root.addEventListener('pointerleave', () => {
      if (!this.chromePointerInside) return;
      this.chromePointerInside = false;
      this.scheduleChromeHoverHide();
    });
    this.chromePeekBtn.addEventListener('click', (event) => {
      if (this.chromeManualHidden) {
        // 键盘激活（Enter/Space）把焦点交给首个控件；鼠标/触摸只需恢复自动模式，
        // 不把焦点留在顶栏里，否则紧接着滚动会被“焦点在工具区内”的保护规则挡住。
        this.exitChromeManualHide(event.detail === 0);
        return;
      }
      this.revealChrome();
      this.profileSelect.focus({ preventScroll: true });
    });
    this.chromeHideBtn.addEventListener('click', () => {
      this.hideChromeManually();
    });
    this.root.addEventListener('focusin', () => {
      const active = this.shadow.activeElement;
      if (active === this.chromePeekBtn) {
        if (this.chromeManualHidden) {
          this.chromeFocusInside = false;
          return;
        }
        this.chromeFocusInside = true;
        this.revealChrome();
        this.profileSelect.focus({ preventScroll: true });
        return;
      }
      this.chromeFocusInside = !!active && this.chromeEl.contains(active);
      if (this.chromeFocusInside) this.clearChromeHoverHideTimer();
    });
    this.root.addEventListener('focusout', () => {
      window.setTimeout(() => {
        const active = this.shadow.activeElement;
        this.chromeFocusInside = !!active && this.chromeEl.contains(active);
        if (!this.chromeFocusInside) this.scheduleChromeHoverHide(0);
      }, 0);
    });

    this.root.querySelector('#drawer-settings-btn')?.addEventListener('click', () => {
      this.callbacks.onOpenOptions();
    });

    this.abLoopBtn.addEventListener('click', () => {
      this.abLoopOpen = !this.abLoopOpen;
      this.abLoopBar.classList.toggle('open', this.abLoopOpen);
      this.abLoopBtn.classList.toggle('active-btn', this.abLoopState.enabled || this.abLoopOpen);
      if (this.abLoopOpen) {
        this.renderAbLoopBar();
      }
    });

    this.abLoopBar.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-ab-action]');
      if (!btn) return;
      const action = btn.dataset.abAction;
      if (action === 'set-a-now') {
        this.callbacks.onAbSetStartNow();
      } else if (action === 'set-b-now') {
        this.callbacks.onAbSetEndNow();
      } else if (action === 'apply-manual') {
        const inpA = this.abLoopBar.querySelector<HTMLInputElement>('#ab-input-a');
        const inpB = this.abLoopBar.querySelector<HTMLInputElement>('#ab-input-b');
        const secA = inpA?.value.trim() ? parseTimestampToSeconds(inpA.value.trim()) : null;
        const secB = inpB?.value.trim() ? parseTimestampToSeconds(inpB.value.trim()) : null;
        if (secA === null || secB === null || secB <= secA + 0.3) {
          this.showToast('请输入有效的起止时间（格式如 01:20，且终点需大于起点）');
          return;
        }
        this.callbacks.onAbSetManualRange(secA, secB);
      } else if (action === 'toggle-ab') {
        this.callbacks.onAbToggle();
      } else if (action === 'clear-ab') {
        this.callbacks.onAbClear();
      }
    });

    this.screenshotBtn.addEventListener('click', () => {
      this.callbacks.onCaptureScreenshot();
    });

    this.bookmarksBtn.addEventListener('click', () => {
      if (this.activeTab === 'bookmarks') {
        this.switchTab('summary');
      } else {
        this.callbacks.onRequestBookmarks();
        this.switchTab('bookmarks');
      }
    });

    this.historyBtn.addEventListener('click', () => {
      if (this.activeTab === 'history') {
        this.switchTab('summary');
      } else {
        this.callbacks.onRequestHistory();
        this.switchTab('history');
      }
    });

    this.expandBtn.addEventListener('click', () => {
      const nextWidth = this.drawerWidth >= 560 ? DEFAULT_DRAWER_WIDTH : WIDE_DRAWER_WIDTH;
      this.applyWidth(nextWidth);
      this.callbacks.onWidthCommit(this.drawerWidth);
    });

    // 左侧边缘自由拖拽调宽（浮动模式下锚定右边缘，保证左边缘跟手）
    let activePointerId: number | null = null;
    let startX = 0;
    let startWidth = DEFAULT_DRAWER_WIDTH;
    let startRightEdge = 0;
    let prevBodyCursor = '';
    let prevBodyUserSelect = '';

    const finishResize = (commit: boolean) => {
      if (activePointerId === null) return;
      try {
        if (this.resizeHandle.hasPointerCapture(activePointerId)) {
          this.resizeHandle.releasePointerCapture(activePointerId);
        }
      } catch {
        // 忽略释放异常
      }
      activePointerId = null;
      this.root.classList.remove('resizing');
      document.body.style.cursor = prevBodyCursor;
      document.body.style.userSelect = prevBodyUserSelect;
      if (commit) {
        this.callbacks.onWidthCommit(this.drawerWidth);
        if (this.floatRect) {
          this.callbacks.onFloatCommit?.(this.floatRect);
        }
      }
    };

    this.resizeHandle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      startX = e.clientX;
      const rect = this.root.getBoundingClientRect();
      startWidth = rect.width || this.drawerWidth;
      startRightEdge = rect.right;
      prevBodyCursor = document.body.style.cursor;
      prevBodyUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'ew-resize';
      document.body.style.userSelect = 'none';
      this.root.classList.add('resizing');
      try {
        this.resizeHandle.setPointerCapture(e.pointerId);
      } catch {
        // 忽略
      }
    });

    this.resizeHandle.addEventListener('pointermove', (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      const nextWidth = this.clampWidth(startWidth + (startX - e.clientX));
      this.applyWidth(nextWidth);
      if (this.floatRect) {
        this.applyFloatRect({
          ...this.floatRect,
          left: startRightEdge - this.drawerWidth
        });
      }
    });

    this.resizeHandle.addEventListener('pointerup', (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      finishResize(true);
    });

    this.resizeHandle.addEventListener('pointercancel', (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      finishResize(false);
    });

    this.resizeHandle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      this.applyWidth(DEFAULT_DRAWER_WIDTH);
      this.callbacks.onWidthCommit(this.drawerWidth);
      this.showToast(`已恢复默认宽度（${this.drawerWidth}px）`);
    });

    // 浮动模式下底部边缘自由拖拽调高
    let bottomPointerId: number | null = null;
    let bottomStartY = 0;
    let bottomStartH = 0;
    const finishBottomResize = (commit: boolean) => {
      if (bottomPointerId === null) return;
      try {
        if (this.resizeBottomHandle.hasPointerCapture(bottomPointerId)) {
          this.resizeBottomHandle.releasePointerCapture(bottomPointerId);
        }
      } catch {
        // 忽略
      }
      bottomPointerId = null;
      this.root.classList.remove('resizing');
      document.body.style.cursor = prevBodyCursor;
      document.body.style.userSelect = prevBodyUserSelect;
      if (commit && this.floatRect) {
        this.callbacks.onFloatCommit?.(this.floatRect);
      }
    };
    this.resizeBottomHandle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.floatRect) return;
      e.preventDefault();
      bottomPointerId = e.pointerId;
      bottomStartY = e.clientY;
      bottomStartH = this.floatRect.height;
      prevBodyCursor = document.body.style.cursor;
      prevBodyUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'ns-resize';
      document.body.style.userSelect = 'none';
      this.root.classList.add('resizing');
      try {
        this.resizeBottomHandle.setPointerCapture(e.pointerId);
      } catch {
        // 忽略
      }
    });
    this.resizeBottomHandle.addEventListener('pointermove', (e) => {
      if (bottomPointerId === null || e.pointerId !== bottomPointerId || !this.floatRect) return;
      const maxH = Math.max(MIN_FLOAT_HEIGHT, window.innerHeight - this.floatRect.top - 8);
      const nextH = Math.min(maxH, Math.max(MIN_FLOAT_HEIGHT, bottomStartH + (e.clientY - bottomStartY)));
      this.applyFloatRect({ ...this.floatRect, height: nextH });
    });
    this.resizeBottomHandle.addEventListener('pointerup', (e) => {
      if (bottomPointerId === null || e.pointerId !== bottomPointerId) return;
      finishBottomResize(true);
    });
    this.resizeBottomHandle.addEventListener('pointercancel', (e) => {
      if (bottomPointerId === null || e.pointerId !== bottomPointerId) return;
      finishBottomResize(false);
    });

    // 停靠回右侧按钮
    this.dockBtn.addEventListener('click', () => {
      this.dockToRight(true, true);
    });

    // 顶部抓手条、收起态顶边触发带与头部空白处均支持拖动自由移动面板（双击一键停靠回右侧）
    const bindMoveHandle = (handle: HTMLElement, ignoreInteractive: boolean) => {
      let movePointerId: number | null = null;
      let moveStarted = false;
      let moveStartX = 0;
      let moveStartY = 0;
      let originLeft = 0;
      let originTop = 0;
      let originHeight = 0;
      let savedCursor = '';
      let savedUserSelect = '';

      const endMove = (commit: boolean) => {
        if (movePointerId === null) return;
        try {
          if (handle.hasPointerCapture(movePointerId)) {
            handle.releasePointerCapture(movePointerId);
          }
        } catch {
          // 忽略
        }
        const didMove = moveStarted;
        movePointerId = null;
        moveStarted = false;
        this.root.classList.remove('dragging', 'resizing');
        document.body.style.cursor = savedCursor;
        document.body.style.userSelect = savedUserSelect;
        if (commit && didMove && this.floatRect) {
          const rightGap = window.innerWidth - (this.floatRect.left + this.drawerWidth);
          if (rightGap <= DOCK_SNAP_MARGIN_PX && this.floatRect.top <= DOCK_SNAP_MARGIN_PX) {
            this.dockToRight(true, true);
          } else {
            this.callbacks.onFloatCommit?.(this.floatRect);
          }
        }
      };

      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (ignoreInteractive) {
          const target = e.target as Element | null;
          if (target?.closest('button, select, option, input, textarea, a, [role="button"]')) return;
        }
        const rect = this.root.getBoundingClientRect();
        movePointerId = e.pointerId;
        moveStarted = false;
        moveStartX = e.clientX;
        moveStartY = e.clientY;
        originLeft = rect.left;
        originTop = rect.top;
        originHeight = this.floatRect
          ? this.floatRect.height
          : Math.min(window.innerHeight - 24, Math.max(420, Math.round(rect.height * 0.92)));
        savedCursor = document.body.style.cursor;
        savedUserSelect = document.body.style.userSelect;
        try {
          handle.setPointerCapture(e.pointerId);
        } catch {
          // 忽略
        }
      });

      handle.addEventListener('pointermove', (e) => {
        if (movePointerId === null || e.pointerId !== movePointerId) return;
        const dx = e.clientX - moveStartX;
        const dy = e.clientY - moveStartY;
        if (!moveStarted) {
          if (Math.hypot(dx, dy) < DRAG_MOVE_THRESHOLD_PX) return;
          moveStarted = true;
          this.clearChromeHoverHideTimer();
          this.root.classList.add('dragging', 'resizing');
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';
        }
        this.applyFloatRect({
          left: originLeft + dx,
          top: originTop + dy,
          height: originHeight
        });
      });

      handle.addEventListener('pointerup', (e) => {
        if (movePointerId === null || e.pointerId !== movePointerId) return;
        endMove(true);
      });

      handle.addEventListener('pointercancel', (e) => {
        if (movePointerId === null || e.pointerId !== movePointerId) return;
        endMove(false);
      });

      handle.addEventListener('dblclick', (e) => {
        if (ignoreInteractive) {
          const target = e.target as Element | null;
          if (target?.closest('button, select, option, input, textarea, a, [role="button"]')) return;
        }
        if (this.floatRect) {
          e.preventDefault();
          this.dockToRight(true, true);
        }
      });
    };

    bindMoveHandle(this.dragBarEl, false);
    bindMoveHandle(this.chromeRevealZone, false);
    bindMoveHandle(this.headerEl, true);

    this.profileSelect.addEventListener('change', () => {
      const nextId = this.profileSelect.value;
      if (nextId && nextId !== this.activeProfileId) {
        const prevId = this.activeProfileId;
        if (
          this.hasRegenerableResult() &&
          !window.confirm('切换模型配置将立即重新生成当前总结，可能产生新的 API 调用与费用。是否继续？')
        ) {
          this.profileSelect.value = prevId;
          return;
        }
        this.activeProfileId = nextId;
        this.callbacks.onProfileChange(nextId);
      }
    });

    this.modeControlEl.addEventListener('pointerleave', () => {
      this.modeControlEl.classList.remove('is-dismissed');
    });

    this.modeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.modeControlEl.classList.remove('is-dismissed');
      this.modeMenuOpen = !this.modeMenuOpen;
      this.modeControlEl.classList.toggle('is-open', this.modeMenuOpen);
      this.modeBtn.setAttribute('aria-expanded', String(this.modeMenuOpen));
      if (!this.modeMenuOpen) {
        this.modeControlEl.classList.add('is-dismissed');
      }
    });

    this.modeBtn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        this.modeControlEl.classList.remove('is-dismissed');
        this.modeMenuOpen = true;
        this.modeControlEl.classList.add('is-open');
        this.modeBtn.setAttribute('aria-expanded', 'true');
        const items = Array.from(this.modeMenuEl.querySelectorAll<HTMLButtonElement>('.mode-menu-btn'));
        const target = e.key === 'ArrowUp' ? items[items.length - 1] : items[0];
        target?.focus();
      }
    });

    this.modeMenuEl.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('.mode-menu-btn[data-mode-id]');
      if (!btn) return;
      const nextMode = btn.dataset.modeId as SummaryMode;
      this.closeModeMenu(true);
      if (!isSummaryModeInGroup(this.currentModeGroup, nextMode)) return;
      this.requestModeChange(nextMode, this.currentModeGroup);
    });

    this.modeMenuEl.addEventListener('keydown', (e) => {
      const items = Array.from(this.modeMenuEl.querySelectorAll<HTMLButtonElement>('.mode-menu-btn'));
      if (items.length === 0) return;
      const idx = items.indexOf(this.shadow.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(idx + 1) % items.length]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(idx - 1 + items.length) % items.length]?.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1]?.focus();
      }
    });

    this.modeGroupButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextGroup = normalizeSummaryModeGroup(btn.dataset.modeGroup);
        if (nextGroup === this.currentModeGroup) return;
        const nextMode = this.groupModeMemory[nextGroup];
        this.requestModeChange(nextMode, nextGroup);
      });
    });

    this.customTemplateBar.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const barActionBtn = target?.closest<HTMLButtonElement>('[data-custom-bar-action]');
      if (barActionBtn) {
        const action = barActionBtn.dataset.customBarAction;
        if (action === 'manage') {
          this.callbacks.onOpenOptions('custom-templates');
        } else if (action === 'close') {
          this.customPickerOpen = false;
          this.syncModePresentation(this.currentMode);
        }
        return;
      }
      const btn = target?.closest<HTMLButtonElement>('[data-custom-preset-id]');
      if (!btn) return;
      const nextId = normalizeCustomPromptPresetId(btn.dataset.customPresetId);
      const tpl = this.customTemplates.find((item) => item.id === nextId);
      if (!tpl) return;
      const targetGroup = this.customPickerOpen ? this.customPickerGroup : this.currentModeGroup;
      if (
        this.currentMode === 'custom' &&
        this.currentModeGroup === targetGroup &&
        this.customPromptPresetId === nextId
      ) {
        this.customPickerOpen = false;
        this.syncModePresentation('custom');
        return;
      }
      if (
        this.hasRegenerableResult() &&
        !window.confirm(`按自定义模板「${tpl.label}」生成将替换当前摘要，是否继续？`)
      ) {
        return;
      }
      this.customPickerOpen = false;
      this.currentModeGroup = targetGroup;
      this.currentMode = 'custom';
      this.groupModeMemory[targetGroup] = 'custom';
      this.customPromptPresetId = nextId;
      if (this.modeMenuEl.dataset.modeGroup !== targetGroup) {
        this.renderModeSelectOptions(targetGroup);
      }
      this.syncModePresentation('custom');
      this.callbacks.onCustomPromptPresetChange?.(nextId, targetGroup);
    });

    this.customPresetOptionsEl.addEventListener('pointerover', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-custom-preset-id]');
      if (!btn) return;
      const tpl = this.customTemplates.find((item) => item.id === btn.dataset.customPresetId);
      if (tpl) {
        this.customPresetDesc.textContent = `${tpl.label}：${tpl.shortDesc}`;
      }
    });

    this.customPresetOptionsEl.addEventListener('pointerleave', () => {
      this.syncCustomPresetPresentation();
    });

    this.tabSummaryBtn.addEventListener('click', () => this.switchTab('summary'));
    this.tabMindmapBtn.addEventListener('click', () => this.switchTab('mindmap'));
    this.tabSourceBtn.addEventListener('click', () => this.switchTab('source'));
    this.tabPartsBtn.addEventListener('click', () => {
      this.callbacks.onRequestHistory();
      this.switchTab('parts');
    });

    // 多轮追问提交（支持纯文字、纯图片或图文混排）
    const submitChat = () => {
      if (this.chatStreamingText !== null) return;
      const rawText = this.chatInputEl.value.trim();
      const images = this.pendingChatImages.length > 0 ? [...this.pendingChatImages] : undefined;
      if (!rawText && !images) return;
      const q = rawText || DEFAULT_CHAT_IMAGE_PROMPT;
      this.chatInputEl.value = '';
      if (images) {
        this.clearPendingChatImages();
      }
      // 刚提交追问时强制滚至对话底部并暂缓课程章节自动跟随，防止视线被拉回播放位置
      this.forceScrollChatBottom = true;
      this.courseNoteUserScrollLockUntil = Date.now() + 8000;
      this.callbacks.onSendChat(q, images);
    };

    this.chatSendBtn.addEventListener('click', submitChat);
    this.chatImgBtn.addEventListener('click', () => {
      if (this.chatStreamingText !== null) return;
      if (this.pendingChatImages.length >= MAX_CHAT_IMAGES_PER_TURN) {
        this.showToast(`每轮追问最多添加 ${MAX_CHAT_IMAGES_PER_TURN} 张图片`);
        return;
      }
      const pickerInput = this.chatImageFileInput as HTMLInputElement & {
        showPicker?: () => void;
      };
      if (typeof pickerInput.showPicker === 'function') {
        try {
          pickerInput.showPicker();
          return;
        } catch {
          // 部分场景回退到 click()
        }
      }
      this.chatImageFileInput.click();
    });
    this.chatImageFileInput.addEventListener('change', () => {
      const files = this.chatImageFileInput.files ? Array.from(this.chatImageFileInput.files) : [];
      this.chatImageFileInput.value = '';
      if (files.length > 0) {
        void this.appendChatImageFiles(files);
      }
    });
    this.chatAttachmentsEl.addEventListener('click', (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLElement>('[data-chat-img-act]');
      if (!btn) return;
      const idx = Number(btn.dataset.chatImgIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.pendingChatImages.length) return;
      const act = btn.dataset.chatImgAct;
      if (act === 'remove') {
        this.pendingChatImages.splice(idx, 1);
        this.chatImageEditGeneration += 1;
        this.renderPendingChatImages();
      } else if (act === 'edit') {
        this.openChatImageEditor(idx);
      }
    });
    this.chatInputEl.addEventListener('paste', (e) => {
      if (!e.isTrusted) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        void this.appendChatImageFiles(imageFiles);
      }
    });
    this.chatInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitChat();
      }
    });

    // 面板内所有会触发生成、截帧、保存、删除/清空、切换配置/模式等交互必须来自真实用户输入。
    // 网页脚本即使能触达宿主节点，也无法用 element.click()/dispatchEvent 伪造 click/keydown/change/input 等手势。
    for (const type of [
      'click',
      'dblclick',
      'keydown',
      'keyup',
      'keypress',
      'change',
      'input',
      'beforeinput',
      'compositionstart',
      'compositionupdate',
      'compositionend',
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'mousedown',
      'mouseup',
      'wheel',
      'touchstart',
      'touchend',
      'contextmenu'
    ] as const) {
      this.root.addEventListener(
        type,
        (event) => {
          if (!event.isTrusted) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true
      );
    }

    document.addEventListener('selectionchange', this.onSelectionChangeBound);
    try {
      this.shadow.addEventListener('selectionchange', this.onSelectionChangeBound);
    } catch {
      // 忽略不支持 shadow selectionchange 的环境
    }
    this.bodyEl.addEventListener('focusout', () => {
      window.setTimeout(() => {
        if (this.pendingScreenshotsDirty) this.tryFlushPendingScreenshots();
      }, 0);
    });

    // 课程总结交互增强：手动滚动时暂停自动跟随 4 秒；悬停板书联动高亮对应截图标注框；悬停时间胶囊高亮所属章节
    const markUserScrollIntent = () => {
      this.courseNoteUserScrollLockUntil = Date.now() + 4000;
    };
    this.bodyEl.addEventListener('wheel', markUserScrollIntent, { passive: true });
    this.bodyEl.addEventListener('touchstart', markUserScrollIntent, { passive: true });
    this.bodyEl.addEventListener('mouseover', (e) => {
      const target = e.target as Element | null;
      if (!target) return;
      const chatTick = target.closest<HTMLButtonElement>('[data-chat-rail-turn]');
      if (chatTick) {
        this.showChatTurnTip(chatTick);
        return;
      }
      if (this.viewState.kind !== 'course_note') return;
      const board = target.closest<HTMLElement>('.cn-board[data-cn-board-id]');
      if (board) {
        const bid = board.dataset.cnBoardId || '';
        const sec = board.dataset.cnSection || '';
        const allAnns = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('.cn-annotation'));
        const sameSectionHasMatch = Boolean(
          sec && allAnns.some((ann) => ann.dataset.cnAnnotation === bid && ann.dataset.cnSection === sec)
        );
        allAnns.forEach((ann) => {
          const matched =
            ann.dataset.cnAnnotation === bid && (!sameSectionHasMatch || ann.dataset.cnSection === sec);
          ann.classList.toggle('is-active', matched);
        });
      }
      const timeEl = target.closest<HTMLElement>('.cn-section-time, .cn-time-link');
      if (timeEl) {
        timeEl.closest<HTMLElement>('.cn-section')?.classList.add('is-time-hovering');
      }
    });
    this.bodyEl.addEventListener('mouseout', (e) => {
      const target = e.target as Element | null;
      const related = e.relatedTarget as Element | null;
      if (!target) return;
      const chatTick = target.closest<HTMLButtonElement>('[data-chat-rail-turn]');
      if (chatTick && (!related || !related.closest('[data-chat-rail-turn]'))) {
        this.hideChatTurnTip();
      }
      if (this.viewState.kind !== 'course_note') return;
      const board = target.closest<HTMLElement>('.cn-board[data-cn-board-id]');
      if (board && (!related || !board.contains(related))) {
        this.bodyEl.querySelectorAll<HTMLElement>('.cn-annotation.is-active').forEach((ann) => {
          ann.classList.remove('is-active');
        });
      }
      const timeEl = target.closest<HTMLElement>('.cn-section-time, .cn-time-link');
      if (timeEl && (!related || !timeEl.contains(related))) {
        timeEl.closest<HTMLElement>('.cn-section')?.classList.remove('is-time-hovering');
      }
    });
    this.bodyEl.addEventListener('focusin', (e) => {
      const chatTick = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-chat-rail-turn]');
      if (chatTick) this.showChatTurnTip(chatTick);
    });
    this.bodyEl.addEventListener('focusout', (e) => {
      const related = e.relatedTarget as Element | null;
      if (!related || !related.closest('[data-chat-rail-turn]')) {
        this.hideChatTurnTip();
      }
    });

    // 主内容区域点击委托
    this.bodyEl.addEventListener('click', (e) => {
      const rawTarget = e.target as Element | null;
      if (!rawTarget) return;

      // 课程总结的本地交互（折叠 / 大纲 / 标注跳板书 / 暂存截图归档 / 反馈表单）
      if (rawTarget.closest('[data-cn-action="import-all-shots"]')) {
        e.preventDefault();
      }
      const chatTick = rawTarget.closest<HTMLButtonElement>('[data-chat-rail-turn]');
      if (chatTick) {
        const idx = Number(chatTick.dataset.chatRailTurn);
        if (Number.isInteger(idx) && idx >= 0) {
          this.jumpToDrawerChatTurn(idx);
        }
        return;
      }

      if (this.handleCourseNoteClick(rawTarget)) return;

      // 兼容 SVG 思维导图节点点击跳转
      const seekTarget = rawTarget.closest('[data-seconds]');
      if (seekTarget) {
        const seconds = Number(seekTarget.getAttribute('data-seconds'));
        if (Number.isFinite(seconds)) {
          this.callbacks.onSeek(seconds);
          return;
        }
      }

      const actionTarget = rawTarget.closest<HTMLElement>('[data-action]');
      if (!actionTarget) return;

      const action = actionTarget.dataset.action;
      if (action === 'open-options') {
        this.callbacks.onOpenOptions();
      } else if (action === 'confirm-fallback') {
        this.callbacks.onRegenerate({ allowFallback: true });
      } else if (action === 'start-asr') {
        this.callbacks.onRegenerate({ allowFallback: false, useAsr: true });
      } else if (action === 'retry-subtitle') {
        this.callbacks.onRegenerate({ allowFallback: false });
      } else if (action === 'retry-current') {
        this.callbacks.onRegenerate({
          allowFallback: this.context?.source === 'fallback',
          useAsr: this.context?.source === 'asr'
        });
      } else if (action === 'copy-subtitles') {
        void this.copyTranscript();
      } else if (action === 'export-srt') {
        this.downloadSubtitlesSrt();
      } else if (action === 'export-txt') {
        this.downloadSubtitlesTxt();
      } else if (action === 'toggle-follow') {
        this.followPlayback = !this.followPlayback;
        this.renderBody();
      } else if (action === 'translate-subtitles') {
        this.callbacks.onTranslateSubtitles();
      } else if (action === 'save-highlight') {
        const container = actionTarget.closest<HTMLElement>('li, .ts-group-entry');
        if (!container) return;
        const clone = container.cloneNode(true) as HTMLElement;
        clone.querySelectorAll('.hl-save-btn, .inline-shot-card').forEach((el) => el.remove());
        const tsEl = clone.querySelector<HTMLElement>('.bili-ai-ts[data-seconds]');
        const seconds = tsEl ? Number(tsEl.dataset.seconds) : undefined;
        const timeLabel = tsEl?.textContent?.trim() || undefined;
        const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) {
          this.callbacks.onAddBookmark({
            text,
            seconds: Number.isFinite(seconds) ? seconds : undefined,
            timeLabel
          });
        }
      } else if (action === 'clear-chat') {
        if (!window.confirm('清空当前追问对话？此操作无法撤销。')) return;
        this.clearPendingChatImages();
        this.callbacks.onClearChat();
      } else if (action === 'preview-chat-img') {
        const turnIdx = Number(actionTarget.dataset.turnIdx);
        const imgIdx = Number(actionTarget.dataset.imgIdx);
        const src = this.chatHistory[turnIdx]?.images?.[imgIdx];
        if (typeof src === 'string') {
          this.openPlainImageLightbox(src, `追问附带图片 ${imgIdx + 1}`);
        }
      } else if (action === 'edit-shot') {
        const id = actionTarget.dataset.shotId;
        const shot = this.screenshots.find((s) => s.id === id);
        if (shot) {
          void openScreenshotImageEditor({
            dataUrl: shot.dataUrl,
            originalDataUrl: shot.originalDataUrl || shot.dataUrl,
            darkTheme: this.isDark,
            onSave: (nextDataUrl) => {
              this.callbacks.onUpdateScreenshotImage(shot.id, nextDataUrl);
            }
          });
        }
      } else if (action === 'delete-shot') {
        const id = actionTarget.dataset.shotId;
        if (id && window.confirm('删除这张截图笔记？此操作无法撤销。')) {
          this.callbacks.onDeleteScreenshot(id);
        }
      } else if (action === 'source-subtab') {
        const targetSub = actionTarget.dataset.subtab === 'comments' ? 'comments' : 'subtitles';
        if (this.sourceSubTab !== targetSub) {
          this.sourceSubTab = targetSub;
          this.renderSourceTab();
        }
      } else if (action === 'loop-subtitle-line') {
        const fromSec = Number(actionTarget.dataset.from);
        const toSec = Number(actionTarget.dataset.to);
        if (Number.isFinite(fromSec) && Number.isFinite(toSec)) {
          this.abLoopOpen = true;
          this.abLoopBar.classList.add('open');
          this.callbacks.onAbLoopSegment(fromSec, Math.max(fromSec + 1, toSec));
        }
      } else if (action === 'toggle-history-qa') {
        this.historyQaOpen = !this.historyQaOpen;
        this.renderHistoryTab();
      } else if (action === 'send-history-qa') {
        const inp = this.bodyEl.querySelector<HTMLInputElement>('#hqa-input');
        const q = inp?.value.trim() || '';
        if (q && this.historyQaStreaming === null) {
          if (inp) inp.value = '';
          this.historyQaDraft = '';
          this.callbacks.onSendHistoryQa(q);
        }
      } else if (action === 'clear-history-qa') {
        if (!window.confirm('清空跨视频问答记录？此操作无法撤销。')) return;
        this.callbacks.onClearHistoryQa();
      } else if (action === 'mm-zoom-in') {
        this.setMindmapTransform(Math.min(2.4, this.mmScale * 1.2), this.mmTx, this.mmTy);
      } else if (action === 'mm-zoom-out') {
        this.setMindmapTransform(Math.max(0.3, this.mmScale / 1.2), this.mmTx, this.mmTy);
      } else if (action === 'mm-reset') {
        this.fitMindmapToViewport();
      } else if (action === 'mm-export-svg') {
        this.downloadMindmapSvg();
      } else if (action === 'mm-export-png') {
        void this.downloadMindmapPng();
      } else if (action === 'open-history') {
        const key = actionTarget.dataset.key;
        const entry = this.historyEntries.find((item) => item.key === key);
        if (entry) {
          this.callbacks.onOpenHistoryEntry(entry);
        }
      } else if (action === 'delete-history') {
        const key = actionTarget.dataset.key;
        if (key && window.confirm('删除这条历史记录？此操作无法撤销。')) this.callbacks.onDeleteHistory(key);
      } else if (action === 'clear-history') {
        if (!window.confirm('清空全部历史记录、摘要缓存与导图？此操作无法撤销。')) return;
        this.callbacks.onClearHistory();
      } else if (action === 'switch-part') {
        const page = Number(actionTarget.dataset.page);
        if (Number.isInteger(page) && page > 0) {
          this.callbacks.onSwitchPart(page);
        }
      } else if (action === 'generate-series') {
        this.callbacks.onGenerateSeriesSummary();
      } else if (action === 'toggle-compare-mode') {
        this.compareMode = !this.compareMode;
        if (!this.compareMode) {
          this.selectedCompareKeys.clear();
        }
        this.renderHistoryTab();
      } else if (action === 'run-compare') {
        const selected = this.historyEntries.filter((item) => this.selectedCompareKeys.has(item.key));
        if (selected.length < 2) {
          this.showToast('请先勾选至少 2 个历史视频进行横向对比');
          return;
        }
        this.compareMode = false;
        this.selectedCompareKeys.clear();
        this.callbacks.onCompareHistoryEntries(selected.slice(0, 4));
      } else if (action === 'export-bookmarks') {
        const md = buildBookmarksExportMarkdown(this.bookmarks);
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
        this.triggerFileDownload(blob, `Bili-AI-跨视频知识库-${new Date().toISOString().slice(0, 10)}.md`);
        this.showToast('已导出跨视频知识库 (.md)');
      } else if (action === 'delete-bookmark') {
        const id = actionTarget.dataset.id;
        if (id && window.confirm('删除这条批注收藏？此操作无法撤销。')) this.callbacks.onDeleteBookmark(id);
      } else if (action === 'clear-bookmarks') {
        if (!window.confirm('清空全部跨视频知识库与批注收藏？此操作无法撤销。')) return;
        this.callbacks.onClearBookmarks();
      }
    });

    this.bodyEl.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (!target) return;
      if (target.classList.contains('history-compare-check')) {
        const key = target.dataset.key || '';
        if (!key) return;
        if (target.checked) {
          if (this.selectedCompareKeys.size >= 4) {
            target.checked = false;
            this.showToast('单次横向对比最多支持选择 4 个视频');
            return;
          }
          this.selectedCompareKeys.add(key);
        } else {
          this.selectedCompareKeys.delete(key);
        }
        this.updateCompareToolbarCount();
      } else if (target.classList.contains('bookmark-note-input')) {
        const id = target.dataset.id;
        if (id) {
          const prevTimer = this.noteDebounceTimers.get(id);
          if (prevTimer !== undefined) {
            window.clearTimeout(prevTimer);
            this.noteDebounceTimers.delete(id);
          }
          const val = target.value.trim();
          const bm = this.bookmarks.find((item) => item.id === id);
          if (bm) bm.note = val;
          this.callbacks.onUpdateBookmarkNote(id, val);
          this.showToast('批注已保存');
        }
      }
    });

    this.bodyEl.addEventListener('input', (e) => {
      const input = e.target as HTMLInputElement | null;
      if (!input) return;
      if (input.id === 'source-search-input') {
        this.sourceSearchRaw = input.value;
        this.searchQuery = input.value.trim().toLowerCase();
        this.renderTranscriptListOnly();
      } else if (input.id === 'history-search-input') {
        this.historySearchRaw = input.value;
        this.historySearchQuery = input.value.trim().toLowerCase();
        this.renderHistoryListOnly();
      } else if (input.id === 'bookmark-search-input') {
        this.bookmarkSearchRaw = input.value;
        this.bookmarkSearchQuery = input.value.trim().toLowerCase();
        this.renderBookmarksListOnly();
      } else if (input.id === 'hqa-input') {
        this.historyQaDraft = input.value;
      } else if (input.classList.contains('bookmark-note-input')) {
        const id = input.dataset.id;
        if (!id) return;
        const val = input.value.trim();
        const bm = this.bookmarks.find((item) => item.id === id);
        if (bm) bm.note = val;
        const prevTimer = this.noteDebounceTimers.get(id);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
        }
        const timer = window.setTimeout(() => {
          this.noteDebounceTimers.delete(id);
          this.callbacks.onUpdateBookmarkNote(id, val);
        }, 350);
        this.noteDebounceTimers.set(id, timer);
      } else if (input.classList.contains('screenshot-caption-input')) {
        const shotId = input.dataset.shotId;
        if (shotId) {
          const shot = this.screenshots.find((s) => s.id === shotId);
          if (shot) shot.caption = input.value;
          // 输入框即时反馈；落盘做 320ms 防抖，避免每敲一个字符就重写整组 JPEG。
          const captionValue = input.value;
          const timerKey = `shot:${shotId}`;
          const prevTimer = this.noteDebounceTimers.get(timerKey);
          if (prevTimer !== undefined) window.clearTimeout(prevTimer);
          const timer = window.setTimeout(() => {
            this.noteDebounceTimers.delete(timerKey);
            this.callbacks.onUpdateScreenshotCaption(shotId, captionValue);
          }, 320);
          this.noteDebounceTimers.set(timerKey, timer);
        }
      } else if (input.id === 'summary-editor-textarea') {
        this.editDraftMarkdown = input.value;
        this.setFooterStats(`自由编辑 · ${this.editDraftMarkdown.length} 字`, 'Ctrl+Enter 保存');
      }
    });

    this.metaBar.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-action="return-current-video"]'
      );
      if (btn) {
        this.callbacks.onReturnCurrentVideo();
      }
    });

    this.bodyEl.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.id === 'hqa-input' && e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const inp = target as HTMLInputElement;
        const q = inp.value.trim();
        if (q && this.historyQaStreaming === null) {
          inp.value = '';
          this.historyQaDraft = '';
          this.callbacks.onSendHistoryQa(q);
        }
        return;
      }
      if (target.id !== 'summary-editor-textarea') return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void this.commitSummaryEdit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (this.isSavingEdit) return;
        this.cancelEditing();
        this.showToast('已取消编辑');
      }
    });

    this.footerActions.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'toggle-more') {
        e.stopPropagation();
        this.footerMoreOpen = !this.footerMoreOpen;
        const menu = this.footerActions.querySelector<HTMLElement>('#drawer-footer-more-menu');
        if (menu) menu.hidden = !this.footerMoreOpen;
        btn.setAttribute('aria-expanded', String(this.footerMoreOpen));
        return;
      }
      this.closeFooterMore();
      if (action === 'abort') {
        this.callbacks.onAbort();
      } else if (action === 'regenerate') {
        this.callbacks.onRegenerate({
          allowFallback: this.context?.source === 'fallback',
          useAsr: this.context?.source === 'asr'
        });
      } else if (action === 'start-edit') {
        this.startSummaryEdit();
      } else if (action === 'cancel-edit') {
        this.cancelEditing();
        this.showToast('已取消编辑');
      } else if (action === 'save-edit') {
        void this.commitSummaryEdit();
      } else if (action === 'copy-markdown') {
        void this.copyMarkdownWithLinks();
      } else if (action === 'export-md') {
        this.downloadMarkdownFile();
      } else if (action === 'export-poster') {
        void this.downloadSummaryPoster();
      }
    });
  }

  private syncTabActiveClass(): void {
    this.tabSummaryBtn.classList.toggle('active', this.activeTab === 'summary');
    this.tabMindmapBtn.classList.toggle('active', this.activeTab === 'mindmap');
    this.tabSourceBtn.classList.toggle('active', this.activeTab === 'source');
    this.tabPartsBtn.classList.toggle('active', this.activeTab === 'parts');
    this.tabSummaryBtn.setAttribute('aria-selected', String(this.activeTab === 'summary'));
    this.tabMindmapBtn.setAttribute('aria-selected', String(this.activeTab === 'mindmap'));
    this.tabSourceBtn.setAttribute('aria-selected', String(this.activeTab === 'source'));
    this.tabPartsBtn.setAttribute('aria-selected', String(this.activeTab === 'parts'));
    this.historyBtn.classList.toggle('active-btn', this.activeTab === 'history');
    this.bookmarksBtn.classList.toggle('active-btn', this.activeTab === 'bookmarks');
  }

  private updateTabLabels(): void {
    if (!this.context) {
      this.tabSourceBtn.textContent = '字幕';
      this.tabSourceBtn.title = '查看原文字幕';
      this.tabPartsBtn.style.display = 'none';
      return;
    }
    if (this.context.source === 'fallback') {
      this.tabSourceBtn.textContent = `热评(${this.context.comments.length})`;
      this.tabSourceBtn.title = `查看热评（共 ${this.context.comments.length} 条）`;
    } else {
      this.tabSourceBtn.textContent = `字幕(${this.context.subtitleCount})`;
      this.tabSourceBtn.title = `查看原文字幕（共 ${this.context.subtitleCount} 句）`;
    }
    this.tabPartsBtn.style.display = this.context.totalPages > 1 ? 'inline-flex' : 'none';
    if (this.context.totalPages > 1) {
      this.tabPartsBtn.textContent = `分P(${this.context.totalPages})`;
      this.tabPartsBtn.title = `查看分P目录（共 ${this.context.totalPages}P）`;
    }
  }

  private updateMetaBar(): void {
    if (this.specialReport) {
      this.metaBar.style.display = 'flex';
      this.metaBar.innerHTML = `
        <div class="video-title" title="${escapeHtml(this.specialReport.title)}">${escapeHtml(this.specialReport.title)}</div>
      `;
      return;
    }

    if (!this.context) {
      this.metaBar.style.display = 'none';
      this.metaBar.innerHTML = '';
      return;
    }

    const c = this.context;
    this.metaBar.style.display = 'flex';
    this.metaBar.innerHTML = `
      <div class="video-title-row">
        <div class="video-title" title="${escapeHtml(c.title)}">${escapeHtml(c.title)}</div>
        ${
          this.isForeignHistory
            ? '<button type="button" class="btn btn-xs meta-return-btn" data-action="return-current-video" title="当前正在回看历史总结，点击返回正在播放的视频">返回当前视频</button>'
            : ''
        }
      </div>
    `;
  }

  private isNearBottom(): boolean {
    const gap = this.bodyEl.scrollHeight - this.bodyEl.scrollTop - this.bodyEl.clientHeight;
    return gap < 72;
  }

  private updateStreamingContent(): void {
    if (this.viewState.kind !== 'streaming' || this.activeTab !== 'summary') return;
    const mdContainer = this.bodyEl.querySelector<HTMLElement>('#streaming-md-body');
    if (!mdContainer) {
      this.renderBody();
      return;
    }
    const markdown = this.viewState.markdown;
    if (markdown === this.lastStreamingMarkdown) return;
    if (this.hasTextSelectionIn(mdContainer)) {
      // 用户正在拖选/复制流式正文：暂停替换 DOM，选区释放后会自动补齐最新内容
      this.streamingUpdateDeferred = true;
      return;
    }
    this.streamingUpdateDeferred = false;
    this.lastStreamingMarkdown = markdown;
    const shouldStickBottom = this.isNearBottom();
    const html = renderMarkdown(markdown, this.context?.duration);
    mdContainer.innerHTML = `${html}<span class="streaming-cursor" aria-hidden="true"></span>`;
    this.refreshSummaryToc();

    if (shouldStickBottom) {
      this.bodyEl.scrollTop = this.bodyEl.scrollHeight;
    }
  }

  /** 流式输出只更新底栏字数与“停止生成”按钮，不逐帧重建整个底栏 DOM。 */
  private updateStreamingFooterProgress(): void {
    const s = this.viewState;
    if (s.kind !== 'streaming') return;
    const charCount = s.markdown.length;
    this.setFooterStats(charCount > 0 ? '正在输出' : '处理中…', charCount > 0 ? `已生成 ${charCount} 字` : '');
    this.footerMoreOpen = false;
    const abortBtn = this.footerActions.querySelector<HTMLButtonElement>('button[data-action="abort"]');
    if (!abortBtn) {
      this.footerActions.innerHTML =
        '<button type="button" class="btn btn-danger btn-xs" data-action="abort">停止生成</button>';
    }
  }

  private renderBody(): void {
    this.closeTocPopover();
    if (this.activeTab === 'bookmarks') {
      this.clearSummaryToc();
      this.renderBookmarksTab();
      return;
    }
    if (this.activeTab === 'history') {
      this.clearSummaryToc();
      this.renderHistoryTab();
      return;
    }
    if (this.activeTab === 'mindmap') {
      this.clearSummaryToc();
      this.renderMindmapTab();
      return;
    }
    if (this.activeTab === 'source') {
      this.clearSummaryToc();
      this.renderSourceTab();
      return;
    }
    if (this.activeTab === 'parts') {
      this.clearSummaryToc();
      this.renderPartsTab();
      return;
    }

    const s = this.viewState;
    if (s.kind === 'course_note') {
      this.renderCourseNoteBody(s);
      return;
    }
    if (s.kind === 'idle') {
      this.clearSummaryToc();
      this.bodyEl.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">准备就绪</h3>
          <p class="state-desc">点击下方按钮即可提取当前 B 站视频内容并调用 AI 生成结构化总结。</p>
          <div class="state-actions">
            <button type="button" class="btn btn-primary" data-action="retry-subtitle">立即开始总结</button>
          </div>
        </div>
      `;
      return;
    }

    if (s.kind === 'loading') {
      this.clearSummaryToc();
      this.bodyEl.innerHTML = `
        <div class="loading-box">
          <div class="spinner" aria-hidden="true"></div>
          <span class="loading-text">${escapeHtml(s.message)}</span>
        </div>
      `;
      return;
    }

    if (s.kind === 'no_config') {
      this.clearSummaryToc();
      this.bodyEl.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">先配置你的 AI 模型吧</h3>
          <p class="state-desc">${escapeHtml(s.message)}<br>支持 DeepSeek、OpenAI、通义千问、硅基流动、Kimi、智谱、Gemini 兼容端点或本地 Ollama。</p>
          <div class="state-actions">
            <button type="button" class="btn btn-primary" data-action="open-options">前往配置 AI 模型</button>
            <button type="button" class="btn" data-action="retry-subtitle">已配置，重试</button>
          </div>
        </div>
      `;
      return;
    }

    if (s.kind === 'need_fallback') {
      this.clearSummaryToc();
      const asrBtn = s.asrConfigured
        ? '<button type="button" class="btn btn-primary" data-action="start-asr">提取音频语音转文字（ASR）</button>'
        : '<button type="button" class="btn" data-action="open-options">配置语音转文字（ASR）</button>';
      this.bodyEl.innerHTML = `
        <div class="state-card warn">
          <h3 class="state-title">未检测到可用视频字幕</h3>
          <p class="state-desc">${escapeHtml(s.reason)}</p>
          <p class="state-desc">当前视频：<strong>${escapeHtml(s.videoMeta.title)}</strong>（UP 主：${escapeHtml(s.videoMeta.ownerName)}）</p>
          <div class="state-actions">
            <button type="button" class="btn ${s.asrConfigured ? '' : 'btn-primary'}" data-action="confirm-fallback">使用「标题+简介+热评」降级总结</button>
            ${asrBtn}
            <button type="button" class="btn" data-action="retry-subtitle">重试获取字幕</button>
          </div>
        </div>
      `;
      return;
    }

    if (s.kind === 'streaming') {
      this.lastStreamingMarkdown = s.markdown;
      this.streamingUpdateDeferred = false;
      const html = s.markdown
        ? renderMarkdown(s.markdown, this.context?.duration)
        : `<p style="color: var(--text-muted);">${escapeHtml(s.statusMessage || '正在生成总结…')}</p>`;
      this.bodyEl.innerHTML = `
        <article class="markdown-body" id="streaming-md-body">
          ${html}<span class="streaming-cursor" aria-hidden="true"></span>
        </article>
      `;
      this.refreshSummaryToc();
      return;
    }

    if (s.kind === 'done') {
      if (this.isEditingSummary) {
        this.clearSummaryToc();
        const activeBefore = this.shadow.activeElement;
        const keepCaret =
          activeBefore instanceof HTMLTextAreaElement && activeBefore.id === 'summary-editor-textarea'
            ? { start: activeBefore.selectionStart, end: activeBefore.selectionEnd }
            : null;
        this.bodyEl.innerHTML = `
          <div class="summary-editor-shell">
            <div class="summary-editor-bar">
              <span>自由编辑总结正文（支持 Markdown 语法与 [MM:SS] 时间戳）</span>
              <span>Ctrl+Enter 保存 · Esc 取消</span>
            </div>
            <textarea
              id="summary-editor-textarea"
              class="summary-editor-textarea"
              spellcheck="false"
              ${this.isSavingEdit ? 'readonly' : ''}
              placeholder="在此自由增删改总结内容…"
            >${escapeHtml(this.editDraftMarkdown)}</textarea>
          </div>
        `;
        const ta = this.bodyEl.querySelector<HTMLTextAreaElement>('#summary-editor-textarea');
        if (ta) {
          const start = keepCaret ? Math.min(keepCaret.start, ta.value.length) : ta.value.length;
          const end = keepCaret ? Math.min(keepCaret.end, ta.value.length) : ta.value.length;
          if (!this.isSavingEdit) ta.focus();
          try {
            ta.setSelectionRange(start, end);
          } catch {
            // 忽略选区恢复异常
          }
        }
        this.lastRenderedShotsSig = '';
        this.lastStreamingMarkdown = '';
        return;
      }

      const { html, unmatchedShots } = this.renderMarkdownWithInlineShots(s.markdown);
      const incompleteNotice = s.incomplete
        ? '<div class="summary-incomplete-notice" role="status">服务端未返回结束原因，内容可能不完整，可重试。</div>'
        : '';
      this.bodyEl.innerHTML = `
        ${this.renderDanmakuSectionHtml()}
        ${incompleteNotice}
        <article class="markdown-body">${html}</article>
        ${this.renderScreenshotsHtml(unmatchedShots)}
        <div id="drawer-chat-section-host"></div>
      `;
      this.decorateHighlightSaveButtons();
      this.lastStreamingMarkdown = '';
      this.streamingUpdateDeferred = false;
      this.lastRenderedShotsSig = this.computeShotsSignature(this.screenshots);
      this.pendingScreenshotsDirty = false;
      this.renderChatSectionOnly(false);
      this.refreshSummaryToc();
      return;
    }

    if (s.kind === 'error') {
      this.lastStreamingMarkdown = '';
      const partialHtml = s.markdownSoFar
        ? `<article class="markdown-body" style="margin-top: 14px; opacity: 0.85;">${renderMarkdown(s.markdownSoFar, this.context?.duration)}</article>`
        : '';
      this.bodyEl.innerHTML = `
        <div class="state-card error">
          <h3 class="state-title">总结遇到问题</h3>
          <p class="state-desc">${escapeHtml(s.message)}</p>
          <div class="state-actions">
            <button type="button" class="btn btn-primary" data-action="retry-current">重新尝试</button>
            <button type="button" class="btn" data-action="open-options">检查模型配置</button>
          </div>
        </div>
        ${partialHtml}
      `;
      this.refreshSummaryToc();
    }
  }

  private clearSummaryToc(): void {
    this.closeTocPopover();
    this.tocItems = [];
    this.tocElements.clear();
    this.tocSignature = '';
    this.activeTocId = null;
    this.syncNavEarState();
  }

  private refreshSummaryToc(): void {
    if (this.activeTab !== 'summary' || this.isEditingSummary) {
      this.clearSummaryToc();
      return;
    }

    const rawEntries: RawTocEntry[] = [];
    const elMap = new Map<string, HTMLElement>();
    let seq = 0;

    const danmakuCard = this.bodyEl.querySelector<HTMLElement>('.danmaku-card');
    if (danmakuCard) {
      const id = `toc-${seq++}`;
      danmakuCard.dataset.tocId = id;
      rawEntries.push({ id, text: '弹幕高能', level: 2, kind: 'danmaku' });
      elMap.set(id, danmakuCard);
    }

    const mdBody = this.bodyEl.querySelector<HTMLElement>(':scope > .markdown-body');
    if (mdBody) {
      const headings = mdBody.querySelectorAll<HTMLElement>('h1, h2, h3, h4');
      headings.forEach((el) => {
        const text = (el.textContent || '').trim();
        if (!text) return;
        const level = Number(el.tagName.slice(1)) || 2;
        const id = `toc-${seq++}`;
        el.dataset.tocId = id;
        rawEntries.push({ id, text, level, kind: 'heading' });
        elMap.set(id, el);
      });
    }

    const shotSection = this.bodyEl.querySelector<HTMLElement>('.screenshots-section');
    if (shotSection) {
      const id = `toc-${seq++}`;
      shotSection.dataset.tocId = id;
      rawEntries.push({ id, text: '截图笔记', level: 2, kind: 'screenshots' });
      elMap.set(id, shotSection);
    }

    const chatSection = this.bodyEl.querySelector<HTMLElement>('#drawer-chat-section-host .chat-section');
    if (chatSection) {
      const id = `toc-${seq++}`;
      chatSection.dataset.tocId = id;
      rawEntries.push({ id, text: '延伸追问', level: 2, kind: 'chat' });
      elMap.set(id, chatSection);
    }

    const normalized = buildNormalizedTocItems(rawEntries);
    const hasAtLeastOneHeading = normalized.some((item) => item.kind === 'heading');
    if (!hasAtLeastOneHeading || normalized.length === 0) {
      this.clearSummaryToc();
      return;
    }

    this.tocElements = elMap;
    const nextSig = normalized.map((item) => `${item.id}:${item.depth}:${item.text}`).join('|');
    if (nextSig !== this.tocSignature) {
      this.tocSignature = nextSig;
      this.tocItems = normalized;
      this.renderSummaryTocUi();
    }

    this.updateTocScrollState();
  }

  private renderSummaryTocUi(): void {
    if (this.navPopoverMode === 'toc') {
      this.renderNavPopoverTocHtml();
      if (this.tocPopoverOpen) {
        this.syncActiveTocVisuals();
      }
    }
    this.syncNavEarState();
  }

  private jumpToTocSection(tocId: string): void {
    const targetEl = this.tocElements.get(tocId);
    if (!targetEl || !this.bodyEl.contains(targetEl)) return;

    this.closeTocPopover();

    // 仅计算抽屉内部 bodyEl 偏移并滚动，绝不调用 scrollIntoView 误滚 B 站外层主页面
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const targetTop = Math.max(0, this.bodyEl.scrollTop + (targetRect.top - bodyRect.top) - 12);
    // 向下跳章时先收起工具区再平滑滚动：锚点补偿不会和原生平滑滚动互相打断，落地后整屏都是正文。
    if (targetTop > this.bodyEl.scrollTop + 1) this.setChromeCollapsed(true, true);
    this.bodyEl.scrollTo({ top: targetTop, behavior: 'smooth' });

    this.activeTocId = tocId;
    this.tocJumpLockUntil = Date.now() + 950;
    this.syncActiveTocVisuals();

    if (this.tocFlashTimer !== null) {
      window.clearTimeout(this.tocFlashTimer);
      this.tocFlashTimer = null;
    }
    this.bodyEl.querySelectorAll('.toc-jump-flash').forEach((el) => el.classList.remove('toc-jump-flash'));
    // 强制重排以允许连续点击同一章节时重新触发高亮动画
    void targetEl.offsetWidth;
    targetEl.classList.add('toc-jump-flash');
    this.tocFlashTimer = window.setTimeout(() => {
      targetEl.classList.remove('toc-jump-flash');
      this.tocFlashTimer = null;
    }, 1300);
  }

  private updateTocScrollState(): void {
    if (this.tocItems.length === 0) return;

    this.tocTopBtn.classList.toggle('scrolled', this.bodyEl.scrollTop > 120);

    // 用户刚点击目录跳转时处于平滑滚动动画中，保留目标高亮防闪烁回跳
    if (Date.now() < this.tocJumpLockUntil) return;

    const isAtBottom =
      this.bodyEl.scrollHeight > this.bodyEl.clientHeight + 20 &&
      this.bodyEl.scrollTop + this.bodyEl.clientHeight >= this.bodyEl.scrollHeight - 8;

    const bodyRect = this.bodyEl.getBoundingClientRect();
    const positions: Array<{ id: string; relativeTop: number }> = [];
    for (const item of this.tocItems) {
      const el = this.tocElements.get(item.id);
      if (!el || !this.bodyEl.contains(el)) continue;
      positions.push({
        id: item.id,
        relativeTop: el.getBoundingClientRect().top - bodyRect.top
      });
    }

    const nextActive = findActiveTocId(positions, 56, isAtBottom);
    if (nextActive && nextActive !== this.activeTocId) {
      this.activeTocId = nextActive;
      this.syncActiveTocVisuals();
    }
  }

  /** 收起时须有足够向上滚动的余量做锚点补偿，避免刚开始阅读就收起时把内容顶走。 */
  private getChromeCollapseThreshold(): number {
    if (this.chromeCollapsed) return CHROME_COLLAPSE_SCROLL_TOP;
    return Math.max(CHROME_COLLAPSE_SCROLL_TOP, this.chromeEl.offsetHeight + 16);
  }

  /** 顶部工具区是否允许自动收起：只在已打开、内容确实可滚动、且用户未操作顶部控件时收起。 */
  private canAutoCollapseChrome(): boolean {
    return (
      this.isOpen &&
      !this.chromeManualHidden &&
      this.bodyEl.scrollHeight > this.bodyEl.clientHeight + 24 &&
      this.bodyEl.scrollTop > this.getChromeCollapseThreshold() &&
      !this.chromePointerInside &&
      !this.chromeFocusInside &&
      !this.tocPopoverOpen
    );
  }

  private clearChromeHoverHideTimer(): void {
    if (this.chromeHoverHideTimer !== null) {
      window.clearTimeout(this.chromeHoverHideTimer);
      this.chromeHoverHideTimer = null;
    }
  }

  private setChromeCollapsed(collapsed: boolean, force = false, compensateScroll = true): void {
    if (collapsed && !force && !this.canAutoCollapseChrome()) return;
    if (this.chromeCollapsed === collapsed) return;
    const previousScrollTop = this.bodyEl.scrollTop;
    const previousHeight = this.chromeEl.offsetHeight;
    this.chromeCollapsed = collapsed;
    this.root.classList.toggle('chrome-collapsed', collapsed);
    this.chromeEl.toggleAttribute('inert', collapsed);
    if (collapsed) {
      this.chromeEl.setAttribute('aria-hidden', 'true');
      this.clearChromeHoverHideTimer();
    } else {
      this.chromeEl.removeAttribute('aria-hidden');
    }
    // 工具区占用了布局高度 H：收起时少滚 H、再展开时多滚 H，让正文在屏幕上保持原位，
    // 否则同一 scrollTop 会因视口上沿移动而让正在读的段落突然跳动 200 多像素。
    const nextHeight = this.chromeEl.offsetHeight;
    let nextScrollTop = previousScrollTop;
    if (!compensateScroll) {
      nextScrollTop = previousScrollTop;
    } else if (collapsed) {
      nextScrollTop = Math.max(0, previousScrollTop - previousHeight);
    } else if (previousScrollTop > 0 && nextHeight > 0) {
      nextScrollTop = previousScrollTop + nextHeight;
    }
    if (nextScrollTop !== previousScrollTop) {
      this.bodyEl.scrollTo({ top: nextScrollTop, behavior: 'instant' });
    }
    // 补偿会派发一次 scroll；先记下最终位置，使它被识别为“非用户滚动”。
    this.lastChromeScrollTop = this.bodyEl.scrollTop;
  }

  private revealChrome(): void {
    if (this.chromeManualHidden) return;
    this.clearChromeHoverHideTimer();
    this.setChromeCollapsed(false, true);
  }

  /** 清除固定隐藏模式；只改状态与提示，不直接改收起状态。 */
  private resetChromeManualHide(): void {
    this.chromeManualHidden = false;
    this.root.classList.remove('chrome-manual-hidden');
    this.chromePeekBtn.removeAttribute('aria-pressed');
    this.chromePeekBtn.title = '显示顶部工具栏（悬停顶部或向上滚动）';
    this.chromePeekBtn.setAttribute('aria-label', '显示顶部工具栏');
    this.chromePeekLabel.textContent = '顶部栏';
  }

  /** 模式二：点击后固定隐藏，悬停/上滑/键盘聚焦均不自动展开；只保留顶部胶囊作为恢复入口。 */
  private hideChromeManually(): void {
    if (!this.isOpen || this.chromeManualHidden) return;
    this.chromeManualHidden = true;
    this.chromePointerInside = false;
    this.chromeFocusInside = false;
    this.root.classList.add('chrome-manual-hidden');
    this.chromePeekBtn.setAttribute('aria-pressed', 'true');
    this.chromePeekBtn.title = '顶部抽屉已固定隐藏；点击恢复自动隐藏模式';
    this.chromePeekBtn.setAttribute('aria-label', '顶部抽屉已固定隐藏，点击恢复自动隐藏模式并显示顶部工具栏');
    this.chromePeekLabel.textContent = '顶部栏 · 点击恢复';
    this.setChromeCollapsed(true, true);
    // 恢复入口必须可达：焦点从即将 inert 的按钮移到常驻胶囊，键盘用户可再次激活恢复。
    this.chromePeekBtn.focus({ preventScroll: true });
  }

  /** 再次点击顶部胶囊：退出模式二、展开工具栏并回到自动隐藏模式。 */
  private exitChromeManualHide(focusFirstControl: boolean): void {
    if (!this.chromeManualHidden) return;
    this.resetChromeManualHide();
    this.chromePointerInside = false;
    this.revealChrome();
    if (focusFirstControl) {
      this.profileSelect.focus({ preventScroll: true });
    } else {
      this.chromePeekBtn.blur();
      this.chromeFocusInside = false;
    }
  }

  /** 悬停或键盘聚焦唤出的工具区：离开后若仍在正文深处，再延迟收起，给用户留出移入操作的时间。 */
  private scheduleChromeHoverHide(delay = CHROME_HOVER_HIDE_DELAY_MS): void {
    this.clearChromeHoverHideTimer();
    if (!this.isOpen || this.chromeCollapsed) return;
    if (this.chromePointerInside || this.chromeFocusInside || this.tocPopoverOpen) return;
    if (this.bodyEl.scrollTop <= this.getChromeCollapseThreshold()) return;
    this.chromeHoverHideTimer = window.setTimeout(() => {
      this.chromeHoverHideTimer = null;
      if (this.canAutoCollapseChrome()) this.setChromeCollapsed(true);
    }, delay);
  }

  private handleChromePointerOver(e: PointerEvent): void {
    const target = e.target as Node | null;
    if (!target) return;
    if (this.chromeManualHidden) return;
    const insideChrome = this.chromeEl.contains(target);
    const onRevealTrigger = this.chromePeekBtn.contains(target) || this.chromeRevealZone.contains(target);
    if (insideChrome || onRevealTrigger) {
      this.chromePointerInside = true;
      this.clearChromeHoverHideTimer();
      if (this.chromeCollapsed) this.revealChrome();
      return;
    }
    if (!this.chromePointerInside) return;
    this.chromePointerInside = false;
    this.scheduleChromeHoverHide();
  }

  private updateChromeOnBodyScroll(): void {
    const top = this.bodyEl.scrollTop;
    const previousTop = this.lastChromeScrollTop;
    this.lastChromeScrollTop = top;
    if (this.chromeManualHidden) return;
    const delta = top - previousTop;
    if (Math.abs(delta) < 0.5) return;
    // 只把“向上滚”与“展开状态回到顶部”视为唤出；已收起后从顶部开始的程序化平滑跳转，
    // 第一帧 scrollTop 仍小于阈值且 delta 为正，不能因此把刚收起的工具区又弹回来。
    if (delta < 0 || (!this.chromeCollapsed && top <= CHROME_COLLAPSE_SCROLL_TOP)) {
      this.revealChrome();
      return;
    }
    if (delta > 0) this.setChromeCollapsed(true);
  }

  private syncChromeToScrollPosition(): void {
    this.lastChromeScrollTop = this.bodyEl.scrollTop;
    if (this.chromeManualHidden) return;
    if (
      this.bodyEl.scrollTop <= CHROME_COLLAPSE_SCROLL_TOP ||
      this.bodyEl.scrollHeight <= this.bodyEl.clientHeight + 24
    ) {
      this.revealChrome();
    }
  }

  private syncActiveTocVisuals(): void {
    const popItems = this.navPopoverEl.querySelectorAll<HTMLButtonElement>('button[data-toc-id]');
    popItems.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tocId === this.activeTocId);
    });
  }

  private renderDanmakuSectionHtml(): string {
    if (this.specialReport) return '';
    const dm = this.context?.danmaku;
    if (!dm || dm.totalCount <= 0 || dm.buckets.length === 0) return '';

    const maxCount = Math.max(1, ...dm.buckets.map((b) => b.count));
    const peakStarts = new Set(dm.peaks.map((p) => p.startSec));

    const barsHtml = dm.buckets
      .map((b) => {
        const pct = Math.max(8, Math.round((b.count / maxCount) * 100));
        const isPeak = peakStarts.has(b.startSec);
        const sampleTip = b.topSamples.length > 0 ? ` · ${b.topSamples.join(' / ')}` : '';
        return `<button type="button" class="danmaku-bar${isPeak ? ' peak' : ''}" style="height:${pct}%;" data-seconds="${b.startSec}" title="${formatSeconds(b.startSec)}-${formatSeconds(b.endSec)} (${b.count} 条弹幕${escapeHtml(sampleTip)})"></button>`;
      })
      .join('');

    const peaksHtml = dm.peaks
      .map((p) => {
        const label = formatSeconds(p.startSec);
        return `
          <div class="danmaku-peak-row">
            <button type="button" class="bili-ai-ts" data-seconds="${p.startSec}" title="点击直跳高能点 ${label}">${label}</button>
            <span>高能 (${p.count}条)：${escapeHtml(p.samples.join(' / ') || '弹幕密集区')}</span>
          </div>
        `;
      })
      .join('');

    const phrasesHtml = dm.topPhrases
      .slice(0, 6)
      .map((item) => `<span class="danmaku-chip">${escapeHtml(item.text)} ×${item.count}</span>`)
      .join('');

    return `
      <section class="danmaku-card">
        <div class="danmaku-head">
          <span>弹幕高能曲线</span>
          <span class="danmaku-sub">共 ${dm.totalCount} 条弹幕 · 点击柱条直跳</span>
        </div>
        <div class="danmaku-bars">${barsHtml}</div>
        ${peaksHtml ? `<div class="danmaku-peaks">${peaksHtml}</div>` : ''}
        ${phrasesHtml ? `<div class="danmaku-phrases">${phrasesHtml}</div>` : ''}
      </section>
    `;
  }

  private decorateHighlightSaveButtons(): void {
    if (this.specialReport || !this.context) return;
    const mdEl = this.bodyEl.querySelector<HTMLElement>('.markdown-body');
    if (!mdEl) return;

    const currentVideoKey = getContextVideoKey(this.context);
    const savedTexts = new Set(
      this.bookmarks
        .filter((b) =>
          b.videoKey
            ? b.videoKey === currentVideoKey
            : Boolean(this.context?.bvid && b.bvid === this.context.bvid && b.page === this.context.page)
        )
        .map((b) => b.text)
    );

    const targets = mdEl.querySelectorAll<HTMLElement>('li:not(.ts-group-item), .ts-group-entry');
    targets.forEach((el) => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('.hl-save-btn, .inline-shot-card').forEach((n) => n.remove());
      const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length < 6) return;

      const isSaved = savedTexts.has(text);
      let btn = el.querySelector<HTMLButtonElement>(':scope > .hl-save-btn');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.action = 'save-highlight';
        const firstShot = el.querySelector(':scope > .inline-shot-card');
        if (firstShot) {
          el.insertBefore(btn, firstShot);
        } else {
          el.appendChild(btn);
        }
      }
      btn.className = `hl-save-btn${isSaved ? ' saved' : ''}`;
      btn.title = isSaved ? '已收藏，再次点击可取消收藏' : '收藏此要点到跨视频知识库';
      btn.textContent = isSaved ? '★ 已藏' : '☆ 收藏';
    });
  }

  private renderSingleShotCard(shot: ScreenshotNote, inline: boolean): string {
    return `
      <div class="screenshot-card${inline ? ' inline-shot-card' : ''}">
        <img class="screenshot-thumb" src="${shot.dataUrl}" data-seconds="${shot.seconds}" title="点击跳转至 ${shot.label}" alt="${shot.label}" />
        <div class="screenshot-meta">
          <button type="button" class="bili-ai-ts" data-seconds="${shot.seconds}">${shot.label}</button>
          <span class="mindmap-hint">${inline ? '正文内嵌' : '文末附带'}</span>
          <div style="display:inline-flex;gap:4px;">
            <button type="button" class="btn btn-xs" data-action="edit-shot" data-shot-id="${escapeHtml(shot.id)}" title="裁剪、旋转、翻转、画箭头/马赛克/文字标注">编辑</button>
            <button type="button" class="btn btn-xs" data-action="delete-shot" data-shot-id="${escapeHtml(shot.id)}">删</button>
          </div>
        </div>
        <input type="text" class="screenshot-caption-input" data-shot-id="${escapeHtml(shot.id)}" value="${escapeHtml(shot.caption || '')}" placeholder="添加画面备注（导出 .md 时同步保留）…" />
      </div>
    `;
  }

  private renderMarkdownWithInlineShots(markdown: string): {
    html: string;
    unmatchedShots: ScreenshotNote[];
  } {
    if (this.specialReport || this.screenshots.length === 0) {
      return {
        html: renderMarkdown(markdown, this.context?.duration),
        unmatchedShots: []
      };
    }

    const plan = planScreenshotInsertions(markdown, this.screenshots);
    if (plan.inlineByLine.size === 0) {
      return {
        html: renderMarkdown(markdown, this.context?.duration),
        unmatchedShots: plan.unmatched
      };
    }

    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const tokenToHtml = new Map<string, string>();
    const annotatedLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const shotsHere = plan.inlineByLine.get(i);
      if (!shotsHere || shotsHere.length === 0) {
        annotatedLines.push(line);
        continue;
      }

      const token = `@@INLINE_SHOT_BLOCK_${i}@@`;
      const cardsHtml = `<div class="inline-shots-wrap">${shotsHere
        .map((shot) => this.renderSingleShotCard(shot, true))
        .join('')}</div>`;
      tokenToHtml.set(token, cardsHtml);

      // 列表项直接把占位符附在行尾以保持 <ul>/<ol> 连续与同时间戳归并正常
      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        annotatedLines.push(`${line} ${token}`);
      } else {
        annotatedLines.push(line);
        annotatedLines.push('');
        annotatedLines.push(token);
        annotatedLines.push('');
      }
    }

    let html = renderMarkdown(annotatedLines.join('\n'), this.context?.duration);
    for (const [token, cardsHtml] of tokenToHtml.entries()) {
      html = html.replace(`<p>${token}</p>`, cardsHtml).replace(token, cardsHtml);
    }

    return { html, unmatchedShots: plan.unmatched };
  }

  private renderScreenshotsHtml(shots: ScreenshotNote[]): string {
    if (shots.length === 0) return '';
    return `
      <section class="screenshots-section">
        <div class="section-sub-head">
          <span>已截取画面（${shots.length} 张 · 当前正文无时间戳，导出时自动附于文末）</span>
        </div>
        <div class="screenshot-grid">
          ${shots.map((shot) => this.renderSingleShotCard(shot, false)).join('')}
        </div>
      </section>
    `;
  }

  private renderChatSectionOnly(syncToc = true): void {
    const host = this.bodyEl.querySelector<HTMLElement>('#drawer-chat-section-host');
    if (!host) return;

    const hasChat = this.chatHistory.length > 0 || this.chatStreamingText !== null;
    if (hasChat && this.hasTextSelectionIn(host)) {
      // 追问流式更新时保护用户正在拖选的回答文本
      this.chatRenderDeferred = true;
      return;
    }
    this.chatRenderDeferred = false;
    if (!hasChat) {
      host.innerHTML = '';
      this.hideChatTurnTip();
      this.activeChatTurnIndex = -1;
      if (syncToc && this.activeTab === 'summary') {
        this.refreshSummaryToc();
      }
      return;
    }

    const forceBottom = this.forceScrollChatBottom;
    const shouldStickBottom = this.isNearBottom() || forceBottom;
    this.forceScrollChatBottom = false;
    const railItems = buildChatTurnRailItems(this.chatHistory);
    let userTurnCounter = 0;
    const turnsHtml = this.chatHistory
      .map((turn, turnIdx) => {
        if (turn.role === 'user') {
          const uIdx = userTurnCounter;
          userTurnCounter += 1;
          const safeImgs = (turn.images ?? []).filter(
            (src): src is string => typeof src === 'string' && SAFE_CHAT_IMAGE_DATA_URL.test(src.trim())
          );
          const imgsHtml =
            safeImgs.length > 0
              ? `<div class="chat-msg-images">${safeImgs
                  .map(
                    (src, imgIdx) =>
                      `<button type="button" class="chat-msg-img-btn" data-action="preview-chat-img" data-turn-idx="${turnIdx}" data-img-idx="${imgIdx}" title="点击放大查看"><img class="chat-msg-img-thumb" src="${escapeHtml(src)}" alt="附带图片 ${imgIdx + 1}" /></button>`
                  )
                  .join('')}</div>`
              : '';
          return `<div class="chat-msg user" data-chat-user-turn="${uIdx}">${imgsHtml}<div class="chat-msg-text">${escapeHtml(turn.content)}</div></div>`;
        }
        return `<div class="chat-msg assistant"><div class="markdown-body">${renderMarkdown(turn.content)}</div></div>`;
      })
      .join('');

    const streamingHtml =
      this.chatStreamingText !== null
        ? `<div class="chat-msg assistant"><div class="markdown-body">${
            this.chatStreamingText
              ? renderMarkdown(this.chatStreamingText)
              : `<span style="color: var(--text-muted);">${escapeHtml(this.chatStatusText || '正在思考回答…')}</span>`
          }<span class="streaming-cursor" aria-hidden="true"></span></div></div>`
        : '';

    if (railItems.length > 0 && (this.activeChatTurnIndex < 0 || this.activeChatTurnIndex >= railItems.length || shouldStickBottom)) {
      this.activeChatTurnIndex = railItems.length - 1;
    }
    const railHtml =
      railItems.length > 0
        ? `<nav class="chat-turn-rail" aria-label="追问轮次导航">${renderChatTurnRailButtonsHtml(railItems, {
            className: 'chat-turn-tick',
            dataAttr: 'data-chat-rail-turn',
            activeIndex: this.activeChatTurnIndex
          })}</nav>`
        : '';

    host.innerHTML = `
      <section class="chat-section">
        <div class="section-sub-head">
          <span>针对本视频的延伸追问（${railItems.length} 轮）</span>
          <button type="button" class="btn btn-xs" data-action="clear-chat">清空对话</button>
        </div>
        <div class="chat-messages-shell">
          ${railHtml}
          <div class="chat-messages">
            ${turnsHtml}
            ${streamingHtml}
          </div>
        </div>
      </section>
    `;

    if (syncToc && this.activeTab === 'summary') {
      this.refreshSummaryToc();
    }

    if (shouldStickBottom) {
      if (
        forceBottom &&
        !this.chromeCollapsed &&
        this.bodyEl.scrollHeight > this.bodyEl.clientHeight + this.getChromeCollapseThreshold()
      ) {
        // 先关闭顶栏再滚到底，避免后续 scroll 事件里的高度补偿把 scrollTop 减回顶栏高度之差
        this.setChromeCollapsed(true, true, false);
      }
      this.bodyEl.scrollTo({ top: this.bodyEl.scrollHeight, behavior: 'instant' });
      this.lastChromeScrollTop = this.bodyEl.scrollTop;
      if (forceBottom) {
        window.requestAnimationFrame(() => {
          if (this.activeTab === 'summary') {
            this.bodyEl.scrollTo({ top: this.bodyEl.scrollHeight, behavior: 'instant' });
            this.lastChromeScrollTop = this.bodyEl.scrollTop;
            this.updateChatTurnRailActive();
          }
        });
      }
    }
    this.updateChatTurnRailActive();
  }

  private updateChatTurnRailActive(): void {
    if (Date.now() < this.chatTurnJumpLockUntil) return;
    const rail = this.bodyEl.querySelector<HTMLElement>('.chat-turn-rail');
    if (!rail) return;
    const nodes = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('[data-chat-user-turn]'));
    if (nodes.length === 0) return;
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const positions = nodes.map((el) => ({
      index: Number(el.dataset.chatUserTurn),
      top: el.getBoundingClientRect().top - bodyRect.top
    }));
    const nextActive = findActiveTurnIndex(positions, 0, 72);
    if (nextActive < 0) return;
    this.activeChatTurnIndex = nextActive;
    rail.querySelectorAll<HTMLButtonElement>('.chat-turn-tick').forEach((btn) => {
      const active = Number(btn.dataset.chatRailTurn) === nextActive;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-current', active ? 'true' : 'false');
    });
  }

  private showChatTurnTip(tick: HTMLButtonElement): void {
    const label = tick.dataset.turnLabel || '';
    const preview = tick.dataset.turnPreview || '';
    const hasImg = tick.dataset.turnImages === '1';
    this.chatTurnTipEl.innerHTML = `
      <div class="chat-turn-tip-head">
        <span>${escapeHtml(label)}</span>
        ${hasImg ? '<span class="chat-turn-tip-img">含图片</span>' : ''}
      </div>
      <div class="chat-turn-tip-text">${escapeHtml(preview)}</div>
    `;
    this.chatTurnTipEl.hidden = false;
    const tickRect = tick.getBoundingClientRect();
    const tipRect = this.chatTurnTipEl.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const tipW = tipRect.width || 220;
    const tipH = tipRect.height || 48;
    // 优先在抽屉左侧外沿展示（不遮正文），空间不足时翻转到刻度右侧。
    // .drawer-root 带 transform: translateX(0)，内部 position: fixed 以 .drawer-root padding box 为包含块，需换算为相对坐标。
    const rootRect = this.root.getBoundingClientRect();
    let viewportLeft = rootRect.left - tipW - 8;
    if (viewportLeft < 10) {
      viewportLeft = Math.min(vw - tipW - 10, tickRect.right + 10);
    }
    const viewportTop = Math.max(
      10,
      Math.min(vh - tipH - 10, tickRect.top + tickRect.height / 2 - tipH / 2)
    );
    this.chatTurnTipEl.style.left = `${Math.round(viewportLeft - rootRect.left - this.root.clientLeft)}px`;
    this.chatTurnTipEl.style.top = `${Math.round(viewportTop - rootRect.top - this.root.clientTop)}px`;
  }

  private hideChatTurnTip(): void {
    if (this.chatTurnTipEl) {
      this.chatTurnTipEl.hidden = true;
    }
  }

  private jumpToDrawerChatTurn(turnIndex: number): void {
    const target = this.bodyEl.querySelector<HTMLElement>(`[data-chat-user-turn="${turnIndex}"]`);
    if (!target) return;
    this.activeChatTurnIndex = turnIndex;
    this.chatTurnJumpLockUntil = Date.now() + 750;
    this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-chat-rail-turn]').forEach((btn) => {
      const active = Number(btn.dataset.chatRailTurn) === turnIndex;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-current', active ? 'true' : 'false');
    });
    this.courseNoteUserScrollLockUntil = Date.now() + 6000;
    if (
      !this.chromeCollapsed &&
      this.bodyEl.scrollHeight > this.bodyEl.clientHeight + this.getChromeCollapseThreshold()
    ) {
      this.setChromeCollapsed(true, true, false);
    }
    this.scrollBodyToElement(target, 'top');
    target.classList.remove('is-flash');
    void target.offsetWidth;
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 1200);
    this.hideChatTurnTip();
  }

  private renderMindmapTab(): void {
    const markdown =
      this.viewState.kind === 'done'
        ? this.viewState.markdown
        : this.viewState.kind === 'course_note'
          ? courseNoteToMarkdown(this.viewState.note)
          : this.viewState.kind === 'streaming'
            ? this.viewState.markdown
            : '';

    if (!markdown.trim()) {
      this.bodyEl.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">暂无导图数据</h3>
          <p class="state-desc">生成视频总结后，这里会自动渲染交互式思维导图，支持缩放、点击节点跳转进度以及导出 SVG / PNG 图片。</p>
        </div>
      `;
      return;
    }

    const courseRootTitle =
      !this.specialReport && this.viewState.kind === 'course_note'
        ? this.viewState.note.title.trim()
        : '';
    const useCourseRootTitle =
      Boolean(courseRootTitle) && !/^(?:视频总结|课程总结|学习笔记)$/.test(courseRootTitle);
    const rootTitle =
      this.specialReport?.title || (useCourseRootTitle ? courseRootTitle : this.context?.title) || '视频总结';
    const tree = parseMarkdownToMindMapTree(rootTitle, markdown);
    const rendered = renderMindMapSvg(tree, this.isDark);
    this.lastRenderedMindmapSvg = rendered.svg;
    this.lastRenderedMindmapSize = { width: rendered.width, height: rendered.height };

    this.bodyEl.innerHTML = `
      <div class="mindmap-shell">
        <div class="mindmap-toolbar">
          <div class="mindmap-toolbar-group">
            <button type="button" class="btn btn-xs" data-action="mm-zoom-out">－</button>
            <button type="button" class="btn btn-xs" data-action="mm-reset">适配</button>
            <button type="button" class="btn btn-xs" data-action="mm-zoom-in">＋</button>
          </div>
          <div class="mindmap-toolbar-group">
            <button type="button" class="btn btn-xs" data-action="mm-export-svg">导出 SVG</button>
            <button type="button" class="btn btn-xs btn-primary" data-action="mm-export-png">导出 PNG</button>
          </div>
        </div>
        <div class="mindmap-viewport" id="mm-viewport">
          <div class="mindmap-stage" id="mm-stage">${rendered.svg}</div>
        </div>
        <div class="mindmap-hint">滚轮缩放 · 拖动平移 · 点击带时间徽章的节点直接跳转视频进度（共 ${rendered.nodeCount} 个节点）</div>
      </div>
    `;

    this.bindMindmapInteractions();
    if (this.mmUserAdjusted) {
      this.setMindmapTransform(this.mmScale, this.mmTx, this.mmTy, false);
    } else {
      this.fitMindmapToViewport();
    }
  }

  private setMindmapTransform(scale: number, tx: number, ty: number, userInitiated = true): void {
    if (userInitiated) this.mmUserAdjusted = true;
    this.mmScale = scale;
    this.mmTx = tx;
    this.mmTy = ty;
    const stage = this.bodyEl.querySelector<HTMLElement>('#mm-stage');
    if (stage) {
      stage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    }
  }

  private fitMindmapToViewport(): void {
    const vp = this.bodyEl.querySelector<HTMLElement>('#mm-viewport');
    if (!vp) return;
    const vw = vp.clientWidth || 380;
    const vh = vp.clientHeight || 360;
    const { width, height } = this.lastRenderedMindmapSize;
    const scale = Math.min(1, Math.max(0.35, Math.min((vw - 16) / width, (vh - 16) / height)));
    const tx = Math.max(8, (vw - width * scale) / 2);
    const ty = Math.max(8, (vh - height * scale) / 2);
    this.mmUserAdjusted = false;
    this.setMindmapTransform(scale, tx, ty, false);
  }

  private bindMindmapInteractions(): void {
    const vp = this.bodyEl.querySelector<HTMLElement>('#mm-viewport');
    if (!vp) return;

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originTx = 0;
    let originTy = 0;

    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const nextScale = Math.max(0.28, Math.min(2.6, this.mmScale * factor));
      const rect = vp.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const ratio = nextScale / this.mmScale;
      const nextTx = cx - (cx - this.mmTx) * ratio;
      const nextTy = cy - (cy - this.mmTy) * ratio;
      this.setMindmapTransform(nextScale, nextTx, nextTy);
    }, { passive: false });

    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if ((e.target as Element | null)?.closest('[data-seconds]')) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      originTx = this.mmTx;
      originTy = this.mmTy;
      vp.classList.add('panning');
      try {
        vp.setPointerCapture(e.pointerId);
      } catch {
        // 忽略
      }
    });

    vp.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.setMindmapTransform(this.mmScale, originTx + (e.clientX - startX), originTy + (e.clientY - startY));
    });

    const endPan = () => {
      dragging = false;
      vp.classList.remove('panning');
    };
    vp.addEventListener('pointerup', endPan);
    vp.addEventListener('pointercancel', endPan);
  }

  private downloadMindmapSvg(): void {
    if (!this.lastRenderedMindmapSvg) return;
    const blob = new Blob([this.lastRenderedMindmapSvg], { type: 'image/svg+xml;charset=utf-8' });
    const title = this.specialReport?.title || this.context?.title || 'mindmap';
    this.triggerFileDownload(blob, `${sanitizeFilename(title)}-导图.svg`);
    this.showToast('已导出 SVG 思维导图');
  }

  private async downloadMindmapPng(): Promise<void> {
    if (!this.lastRenderedMindmapSvg) return;
    const svgBlob = new Blob([this.lastRenderedMindmapSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('PNG 渲染失败'));
        el.src = url;
      });
      const scale = 2;
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(this.lastRenderedMindmapSize.width * scale);
      canvas.height = Math.ceil(this.lastRenderedMindmapSize.height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 不可用');
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0);
      const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!pngBlob) throw new Error('导出 PNG 失败');
      const title = this.specialReport?.title || this.context?.title || 'mindmap';
      this.triggerFileDownload(pngBlob, `${sanitizeFilename(title)}-导图.png`);
      this.showToast('已导出高清 PNG 思维导图');
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : '导出 PNG 失败');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private renderAbLoopBar(): void {
    const st = this.abLoopState;
    const aVal = st.startSec !== null ? formatSeconds(st.startSec) : '';
    const bVal = st.endSec !== null ? formatSeconds(st.endSec) : '';
    const canToggle = st.startSec !== null && st.endSec !== null && st.endSec > st.startSec + 0.3;
    this.abLoopBar.innerHTML = `
      <div class="ab-loop-row" style="justify-content: space-between;">
        <span style="font-weight:700;color:var(--text);">A-B 区间重复循环播放</span>
        ${
          st.enabled
            ? `<span class="ab-loop-badge">循环中 · 已循环 ${st.loopCount} 次</span>`
            : '<span class="mindmap-hint">选定起止点即可重复精听/反复观看片段</span>'
        }
      </div>
      <div class="ab-loop-row">
        <button type="button" class="btn btn-xs" data-ab-action="set-a-now" title="将当前播放时间设为起点 A">设当前为 A</button>
        <input type="text" id="ab-input-a" class="ab-time-input" value="${escapeHtml(aVal)}" placeholder="00:00" />
        <span class="mindmap-hint">→</span>
        <button type="button" class="btn btn-xs" data-ab-action="set-b-now" title="将当前播放时间设为终点 B 并自动循环">设当前为 B</button>
        <input type="text" id="ab-input-b" class="ab-time-input" value="${escapeHtml(bVal)}" placeholder="00:30" />
        <button type="button" class="btn btn-xs" data-ab-action="apply-manual" title="按输入时间应用区间">应用</button>
      </div>
      <div class="ab-loop-row" style="justify-content: flex-end;">
        <button type="button" class="btn btn-xs ${st.enabled ? 'btn-pill-active' : 'btn-primary'}" data-ab-action="toggle-ab" ${canToggle ? '' : 'disabled'}>
          ${st.enabled ? '暂停循环' : '开启循环'}
        </button>
        <button type="button" class="btn btn-xs" data-ab-action="clear-ab">清除区间</button>
      </div>
    `;
  }

  private renderSourceTab(): void {
    if (!this.context) {
      this.bodyEl.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">暂无提取内容</h3>
          <p class="state-desc">开始总结后，这里会展示视频的原始字幕（支持实时高亮跟随、双语翻译、检索与跳转）或降级参考的高赞评论。</p>
        </div>
      `;
      return;
    }

    if (this.context.source === 'subtitle' || this.context.source === 'asr') {
      if (this.context.subtitles.length === 0) {
        const isAsr = this.context.source === 'asr';
        this.bodyEl.innerHTML = `
          <div class="state-card">
            <h3 class="state-title">本地历史缓存秒开中（未保存原文字幕）</h3>
            <p class="state-desc">为节省浏览器本地空间，历史记录只保存了总结正文，未持久化全量原始字幕与弹幕。点击下方按钮重新拉取即可查看完整字幕、双语翻译并导出 .srt / .txt。</p>
            <div class="state-actions">
              <button type="button" class="btn btn-primary" data-action="${isAsr ? 'start-asr' : 'retry-subtitle'}">${isAsr ? '重新语音转写并拉取字幕' : '拉取完整字幕并刷新'}</button>
            </div>
          </div>
        `;
        return;
      }

      const hasComments = this.context.comments.length > 0;
      const subSwitchHtml = hasComments
        ? `<div class="source-actions-row">
             <button type="button" class="btn btn-xs ${this.sourceSubTab === 'subtitles' ? 'btn-pill-active' : ''}" data-action="source-subtab" data-subtab="subtitles">原文字幕 (${this.context.subtitles.length})</button>
             <button type="button" class="btn btn-xs ${this.sourceSubTab === 'comments' ? 'btn-pill-active' : ''}" data-action="source-subtab" data-subtab="comments">交叉核验热评 (${this.context.comments.length})</button>
           </div>`
        : '';

      if (hasComments && this.sourceSubTab === 'comments') {
        const cards = this.context.comments
          .map(
            (c) => `
              <div class="comment-card">
                <div class="comment-head">
                  <span class="comment-author">${c.isTop ? '[置顶] ' : ''}${escapeHtml(c.author)}</span>
                  <span>${c.likes} 赞</span>
                </div>
                <div class="comment-body">${escapeHtml(c.content)}</div>
              </div>
            `
          )
          .join('');
        this.bodyEl.innerHTML = `
          ${subSwitchHtml}
          <div class="transcript-list">${cards}</div>
        `;
        return;
      }

      const hasAnyTranslation = this.context.subtitles.some((s) => Boolean(s.translated));
      const hasTs = this.context.hasTimestamps !== false;
      this.bodyEl.innerHTML = `
        ${subSwitchHtml}
        <div class="source-toolbar">
          <input
            type="text"
            id="source-search-input"
            class="search-input"
            placeholder="搜索字幕关键词…"
          value="${escapeHtml(this.sourceSearchRaw)}"
          />
          <button type="button" class="btn btn-xs" data-action="copy-subtitles">复制</button>
        </div>
        <div class="source-actions-row">
          <button type="button" class="btn btn-xs ${this.followPlayback ? 'btn-pill-active' : ''}" data-action="toggle-follow" ${hasTs ? '' : 'disabled title="无时间轴纯文本不支持播放跟随"'}>
            ${this.followPlayback ? '跟随播放：开' : '跟随播放：关'}
          </button>
          <button type="button" class="btn btn-xs" data-action="translate-subtitles" ${this.translatingSubtitles ? 'disabled' : ''}>
            ${this.translatingSubtitles ? '双语翻译中…' : hasAnyTranslation ? '重新双语翻译' : 'AI 双语翻译'}
          </button>
          <button type="button" class="btn btn-xs" data-action="export-srt" ${hasTs ? 'title="下载标准 .srt 字幕文件（含双语译文）"' : 'disabled title="当前为无时间轴纯文本转写，请使用导出 .txt"'}>导出 .srt</button>
          <button type="button" class="btn btn-xs" data-action="export-txt" title="下载纯文本讲稿 .txt">导出 .txt</button>
        </div>
        <div class="transcript-list" id="transcript-list-container"></div>
      `;
      this.renderTranscriptListOnly();
      return;
    }

    const commentsHtml =
      this.context.comments.length > 0
        ? this.context.comments
            .map(
              (c) => `
                <div class="comment-card">
                  <div class="comment-head">
                    <span class="comment-author">${c.isTop ? '[置顶] ' : ''}${escapeHtml(c.author)}</span>
                    <span>${c.likes} 赞</span>
                  </div>
                  <div class="comment-body">${escapeHtml(c.content)}</div>
                </div>
              `
            )
            .join('')
        : '<div class="state-card"><p class="state-desc">该视频暂未拉取到热门评论，总结仅参考标题与简介。</p></div>';

    const descBlock = this.context.desc
      ? `<div class="comment-card" style="margin-bottom: 10px;">
           <div class="comment-head"><span class="comment-author">视频简介</span></div>
           <div class="comment-body">${escapeHtml(this.context.desc)}</div>
         </div>`
      : '';

    this.bodyEl.innerHTML = `
      ${descBlock}
      <div class="transcript-list">${commentsHtml}</div>
    `;
  }

  private renderTranscriptListOnly(): void {
    const container = this.bodyEl.querySelector<HTMLElement>('#transcript-list-container');
    if (!container || !this.context) return;

    const keyword = this.searchQuery;
    const rows = this.context.subtitles
      .map((seg, idx) => ({ seg, idx }))
      .filter(({ seg }) =>
        keyword
          ? seg.content.toLowerCase().includes(keyword) ||
            (seg.translated?.toLowerCase().includes(keyword) ?? false)
          : true
      );

    if (rows.length === 0) {
      container.innerHTML = `<div class="state-card"><p class="state-desc">没有匹配「${escapeHtml(keyword)}」的字幕内容。</p></div>`;
      return;
    }

    const hasTimestamps = this.context.hasTimestamps !== false;
    container.innerHTML = rows
      .map(({ seg, idx }) => {
        const transHtml = seg.translated
          ? `<span class="transcript-trans">${escapeHtml(seg.translated)}</span>`
          : '';
        if (!hasTimestamps) {
          return `
            <div class="transcript-row" data-idx="${idx}">
              <span class="part-num">${idx + 1}</span>
              <div class="transcript-content-col">
                <span class="transcript-text">${escapeHtml(seg.content)}</span>
                ${transHtml}
              </div>
            </div>
          `;
        }
        const exactSec = Number(Math.max(0, seg.from).toFixed(1));
        const endSec = Number(Math.max(exactSec + 1.2, seg.to || exactSec + 3).toFixed(1));
        const label = formatSeconds(seg.from);
        const activeClass = idx === this.activeSubtitleIndex ? ' active-line' : '';
        return `
          <div class="transcript-row${activeClass}" data-idx="${idx}">
            <button type="button" class="bili-ai-ts" data-seconds="${exactSec}" title="点击精准跳转至 ${label}">${label}</button>
            <div class="transcript-content-col">
              <span class="transcript-text">${escapeHtml(seg.content)}</span>
              ${transHtml}
            </div>
            <button type="button" class="sub-loop-btn" data-action="loop-subtitle-line" data-from="${exactSec}" data-to="${endSec}" title="A-B 重复循环播放此句">↻</button>
          </div>
        `;
      })
      .join('');
  }

  private renderPartsTab(): void {
    if (!this.context || !this.context.pages || this.context.pages.length <= 1) {
      this.bodyEl.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">单集视频</h3>
          <p class="state-desc">当前视频没有多个分 P 或分集目录。</p>
        </div>
      `;
      return;
    }

    const doneCount = this.summarizedPages.size;
    const pages = this.context.pages;
    const seriesBtn =
      doneCount >= 2
        ? `<button type="button" class="btn btn-primary btn-xs" data-action="generate-series">汇总已总结的 ${doneCount} P 生成系列总纲</button>`
        : `<span class="mindmap-hint">已总结 ${doneCount}/${pages.length} P（累计 2 P 以上可一键生成系列总纲）</span>`;

    this.bodyEl.innerHTML = `
      <div class="source-actions-row" style="justify-content: space-between;">
        ${seriesBtn}
      </div>
      <div class="transcript-list">
        ${pages
          .map((p) => {
            const isCurrent = p.page === this.context!.page;
            const isDone = this.summarizedPages.has(p.page);
            return `
              <div class="part-row${isCurrent ? ' current-part' : ''}" data-action="switch-part" data-page="${p.page}">
                <div class="part-left">
                  <span class="part-num">P${p.page}</span>
                  <span class="part-name" title="${escapeHtml(p.part)}">${escapeHtml(p.part)}</span>
                </div>
                <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                  ${isDone ? '<span class="part-done-dot" title="已保存本地总结"></span>' : ''}
                  <span class="mindmap-hint">${formatSeconds(p.duration)}</span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  private renderHistoryTab(): void {
    const compareBtnLabel = this.compareMode ? '取消对比' : '多视频对比';
    const prevActive = this.shadow.activeElement;
    const prevId = prevActive instanceof HTMLElement ? prevActive.id : '';
    const prevSelStart = prevActive instanceof HTMLInputElement ? prevActive.selectionStart : null;
    const prevSelEnd = prevActive instanceof HTMLInputElement ? prevActive.selectionEnd : null;
    this.bodyEl.innerHTML = `
      <div class="source-toolbar">
        <input
          type="text"
          id="history-search-input"
          class="search-input"
          placeholder="搜索历史总结标题、UP 主或关键词…"
          value="${escapeHtml(this.historySearchRaw)}"
        />
        ${
          this.historyEntries.length > 0 || this.bookmarks.length > 0
            ? `<button type="button" class="btn btn-xs ${this.historyQaOpen ? 'btn-pill-active' : ''}" data-action="toggle-history-qa" title="针对所有本地历史视频总结与知识库进行 AI 检索问答">历史问答</button>`
            : ''
        }
        ${
          this.historyEntries.length >= 2
            ? `<button type="button" class="btn btn-xs ${this.compareMode ? 'btn-pill-active' : ''}" data-action="toggle-compare-mode">${compareBtnLabel}</button>`
            : ''
        }
        ${
          this.historyEntries.length > 0
            ? '<button type="button" class="btn btn-xs btn-danger" data-action="clear-history">清空</button>'
            : ''
        }
      </div>
      ${
        this.historyQaOpen
          ? `<div class="hqa-panel" id="hqa-panel">
              <div class="section-sub-head" style="margin-bottom:0;">
                <span>跨视频「本地历史问答」（检索全部历史笔记与收藏）</span>
                ${this.historyQaTurns.length > 0 ? '<button type="button" class="btn btn-xs" data-action="clear-history-qa">清空</button>' : ''}
              </div>
              <div class="hqa-input-row">
                <input type="text" id="hqa-input" class="search-input" placeholder="例如：我之前看过的视频里，谁提到了 XX 参数/方法？" value="${escapeHtml(this.historyQaDraft)}" />
                <button type="button" class="btn btn-primary btn-xs" id="hqa-send-btn" data-action="send-history-qa" ${this.historyQaStreaming !== null ? 'disabled' : ''}>
                  ${this.historyQaStreaming !== null ? '思考中…' : '提问'}
                </button>
              </div>
              <div id="hqa-messages-host"></div>
            </div>`
          : ''
      }
      ${
        this.compareMode
          ? `<div class="compare-bar">
              <span>勾选 2~4 个同类视频，一键生成横向对比表</span>
              <button type="button" class="btn btn-primary btn-xs" id="run-compare-btn" data-action="run-compare">对比生成 (${this.selectedCompareKeys.size}/4)</button>
            </div>`
          : ''
      }
      <div class="transcript-list" id="history-list-container"></div>
    `;
    if (this.historyQaOpen) {
      this.renderHistoryQaSectionOnly();
    }
    this.renderHistoryListOnly();
    if (prevId) {
      const nextActive = this.bodyEl.querySelector<HTMLElement>(`#${prevId}`);
      if (nextActive instanceof HTMLInputElement || nextActive instanceof HTMLTextAreaElement) {
        nextActive.focus();
        if (prevSelStart !== null && prevSelEnd !== null) {
          try {
            nextActive.setSelectionRange(
              Math.min(prevSelStart, nextActive.value.length),
              Math.min(prevSelEnd, nextActive.value.length)
            );
          } catch {
            // 忽略选区恢复异常
          }
        }
      }
    }
  }

  private renderHistoryQaSectionOnly(): void {
    const host = this.bodyEl.querySelector<HTMLElement>('#hqa-messages-host');
    const sendBtn = this.bodyEl.querySelector<HTMLButtonElement>('#hqa-send-btn');
    if (sendBtn) {
      const busy = this.historyQaStreaming !== null;
      sendBtn.disabled = busy;
      sendBtn.textContent = busy ? '思考中…' : '提问';
    }
    if (!host) return;

    const sourcesHtml =
      this.historyQaSources.length > 0
        ? `<div class="hqa-sources">
             <span>参考视频：</span>
             ${this.historyQaSources
               .map(
                 (s) =>
                   `<a class="hqa-source-chip" href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</a>`
               )
               .join('')}
           </div>`
        : '';

    const turnsHtml = this.historyQaTurns
      .map((turn) =>
        turn.role === 'user'
          ? `<div class="chat-msg user">${escapeHtml(turn.content)}</div>`
          : `<div class="chat-msg assistant"><div class="markdown-body">${renderMarkdown(turn.content)}</div></div>`
      )
      .join('');

    const streamingHtml =
      this.historyQaStreaming !== null
        ? `<div class="chat-msg assistant"><div class="markdown-body">${
            this.historyQaStreaming
              ? renderMarkdown(this.historyQaStreaming)
              : `<span style="color:var(--text-muted);">${escapeHtml(this.historyQaStatus || '正在检索历史记录…')}</span>`
          }<span class="streaming-cursor" aria-hidden="true"></span></div></div>`
        : '';

    if (!sourcesHtml && !turnsHtml && !streamingHtml) {
      host.innerHTML = '';
      return;
    }

    host.innerHTML = `
      ${sourcesHtml}
      <div class="chat-messages" style="margin-top:6px;">
        ${turnsHtml}
        ${streamingHtml}
      </div>
    `;
  }

  private updateCompareToolbarCount(): void {
    const btn = this.bodyEl.querySelector<HTMLButtonElement>('#run-compare-btn');
    if (btn) {
      btn.textContent = `对比生成 (${this.selectedCompareKeys.size}/4)`;
    }
  }

  private renderHistoryListOnly(): void {
    const container = this.bodyEl.querySelector<HTMLElement>('#history-list-container');
    if (!container) return;

    const q = this.historySearchQuery;
    const readableOf = (item: SummaryHistoryEntry) =>
      extractReadableHistoryMarkdown(item.markdown, item.mode);
    const list = q
      ? this.historyEntries.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            item.ownerName.toLowerCase().includes(q) ||
            readableOf(item).toLowerCase().includes(q)
        )
      : this.historyEntries;

    if (list.length === 0) {
      container.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">${q ? '未找到匹配记录' : '还没有历史总结'}</h3>
          <p class="state-desc">${q ? `没有包含「${escapeHtml(q)}」的历史笔记。` : '每完成一次视频总结都会自动保存到本地，下次打开同一视频直接秒开免重复耗 Token。'}</p>
        </div>
      `;
      return;
    }

    const modeLabelMap: Record<SummaryMode, string> = {
      standard: '标准总结',
      brief: '省流总结',
      detailed: '深度总结',
      classroom: '学习·标准',
      custom: '自定义总结'
    };

    container.innerHTML = list
      .map((item) => {
        const dateText = new Date(item.updatedAt).toLocaleString('zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit'
        });
        const previewRaw = readableOf(item)
          .split('\n')
          .filter((line) => !/^\s*[-*+]?\s*(?:\[\d{1,3}:\d{2}(?::\d{2})?\]\s*)?画面参考\s*[：:]/.test(line))
          .filter((line) => !/^\s*>?\s*\*\*板书\s*\d*\*\*\s*$/.test(line))
          .join(' ');
        const preview = formatPosterMathText(previewRaw.replace(/[#>*`[\]]/g, ''))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 110);
        const checked = this.selectedCompareKeys.has(item.key);
        return `
          <div class="history-card">
            <div class="history-card-top">
              ${
                this.compareMode
                  ? `<input type="checkbox" class="history-compare-check" data-key="${escapeHtml(item.key)}" ${checked ? 'checked' : ''} />`
                  : ''
              }
              <div class="history-title" data-action="open-history" data-key="${escapeHtml(item.key)}">${escapeHtml(item.title)}</div>
            </div>
            <div class="history-meta">
              <span>${escapeHtml(item.ownerName)}</span>
              <span>· ${item.mode === 'custom' && item.modeGroup === 'study' ? '学习·自定义' : (modeLabelMap[item.mode] ?? item.mode)}</span>
              <span>· ${dateText}</span>
            </div>
            <div class="history-preview">${escapeHtml(preview)}</div>
            <div class="history-actions">
              <a class="btn btn-xs" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">原视频</a>
              <button type="button" class="btn btn-xs btn-primary" data-action="open-history" data-key="${escapeHtml(item.key)}">查看笔记</button>
              <button type="button" class="btn btn-xs" data-action="delete-history" data-key="${escapeHtml(item.key)}">删除</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  private renderBookmarksTab(): void {
    this.bodyEl.innerHTML = `
      <div class="source-toolbar">
        <input
          type="text"
          id="bookmark-search-input"
          class="search-input"
          placeholder="搜索跨视频收藏要点、批注或视频标题…"
          value="${escapeHtml(this.bookmarkSearchRaw)}"
        />
        ${
          this.bookmarks.length > 0
            ? `<button type="button" class="btn btn-xs" data-action="export-bookmarks">导出 .md</button>
               <button type="button" class="btn btn-xs btn-danger" data-action="clear-bookmarks">清空</button>`
            : ''
        }
      </div>
      <div class="transcript-list" id="bookmarks-list-container"></div>
    `;
    this.renderBookmarksListOnly();
  }

  private renderBookmarksListOnly(): void {
    const container = this.bodyEl.querySelector<HTMLElement>('#bookmarks-list-container');
    if (!container) return;

    const q = this.bookmarkSearchQuery;
    const list = q
      ? this.bookmarks.filter(
          (item) =>
            item.text.toLowerCase().includes(q) ||
            item.note.toLowerCase().includes(q) ||
            item.title.toLowerCase().includes(q) ||
            item.ownerName.toLowerCase().includes(q)
        )
      : this.bookmarks;

    if (list.length === 0) {
      container.innerHTML = `
        <div class="state-card">
          <h3 class="state-title">${q ? '未找到匹配收藏' : '跨视频知识库暂无收藏'}</h3>
          <p class="state-desc">${
            q
              ? `没有包含「${escapeHtml(q)}」的收藏要点。`
              : '点击任意视频总结要点右侧的「☆ 收藏」，即可将干货与个人批注沉淀到这里，支持跨视频检索与一键导出错题本。'
          }</p>
        </div>
      `;
      return;
    }

    const currentVideoKey = getContextVideoKey(this.context);
    ensureKatexStyleInShadow(this.shadow);
    container.innerHTML = list
      .map((item) => {
        const jumpUrl =
          typeof item.seconds === 'number'
            ? appendTimeParamToUrl(item.url, item.seconds)
            : item.url;
        const isCurrentVideo =
          Boolean(currentVideoKey) &&
          (item.videoKey
            ? item.videoKey === currentVideoKey
            : Boolean(this.context?.bvid && this.context.bvid === item.bvid && this.context.page === item.page));
        const timeBadge =
          typeof item.seconds === 'number'
            ? isCurrentVideo
              ? `<button type="button" class="bili-ai-ts" data-seconds="${item.seconds}">${escapeHtml(item.timeLabel || formatSeconds(item.seconds))}</button>`
              : `<a class="bili-ai-ts" href="${escapeHtml(jumpUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">${escapeHtml(item.timeLabel || formatSeconds(item.seconds))}</a>`
            : '';

        return `
          <div class="bookmark-card">
            <div class="history-meta">
              ${timeBadge}
              <a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" style="color:var(--text);font-weight:600;text-decoration:none;">${escapeHtml(item.title)}</a>
              <span>· ${escapeHtml(item.ownerName)}</span>
            </div>
            <div class="bookmark-text">${renderCourseNoteTitleHtml(item.text)}</div>
            <input
              type="text"
              class="bookmark-note-input"
              data-id="${escapeHtml(item.id)}"
              value="${escapeHtml(item.note)}"
              placeholder="添加个人批注 / 错题备注（自动保存）…"
            />
            <div class="history-actions">
              <button type="button" class="btn btn-xs" data-action="delete-bookmark" data-id="${escapeHtml(item.id)}">移除</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  private renderFooterMoreControls(opts: {
    editLabel: string;
    editTitle: string;
    editActive?: boolean;
    copyTitle: string;
    exportTitle: string;
    posterTitle: string;
  }): string {
    const moreOpen = this.footerMoreOpen;
    const editActive = Boolean(opts.editActive);
    return `
      <button type="button" class="btn btn-primary btn-xs footer-regen-btn" data-action="regenerate">重新生成</button>
      <div class="footer-more-wrap" id="drawer-footer-more-wrap">
        <button
          type="button"
          class="btn btn-xs footer-more-btn${editActive ? ' is-active' : ''}"
          id="drawer-footer-more-btn"
          data-action="toggle-more"
          aria-haspopup="menu"
          aria-expanded="${moreOpen ? 'true' : 'false'}"
          aria-controls="drawer-footer-more-menu"
          title="更多操作（编辑、复制、导出 .md、分享海报）"
        >
          <span>更多</span>
          ${FOOTER_MORE_CHEVRON_SVG}
        </button>
        <div class="footer-more-menu" id="drawer-footer-more-menu" role="menu"${moreOpen ? '' : ' hidden'}>
          <button type="button" class="footer-more-item${editActive ? ' is-active' : ''}" role="menuitem" data-action="start-edit" title="${escapeHtml(opts.editTitle)}">
            ${FOOTER_EDIT_SVG}
            <span class="footer-more-item-label">${escapeHtml(opts.editLabel)}</span>
          </button>
          <button type="button" class="footer-more-item" role="menuitem" data-action="copy-markdown" title="${escapeHtml(opts.copyTitle)}">
            ${FOOTER_COPY_SVG}
            <span class="footer-more-item-label">复制</span>
          </button>
          <button type="button" class="footer-more-item" role="menuitem" data-action="export-md" title="${escapeHtml(opts.exportTitle)}">
            ${FOOTER_EXPORT_SVG}
            <span class="footer-more-item-label">导出 .md</span>
          </button>
          <button type="button" class="footer-more-item" role="menuitem" data-action="export-poster" ${this.posterGenerating ? 'disabled' : ''} title="${escapeHtml(opts.posterTitle)}">
            ${FOOTER_POSTER_SVG}
            <span class="footer-more-item-label">${this.posterGenerating ? '生成中…' : '分享海报'}</span>
          </button>
        </div>
      </div>
    `;
  }

  private setFooterStats(primary: string, secondary = ''): void {
    this.footerStatsPrimary.textContent = primary;
    this.footerStatsSecondary.textContent = secondary;
    this.footerStatsSep.hidden = !secondary;
    this.footerStatsSecondary.hidden = !secondary;
    this.footerStats.title = secondary ? `${primary} · ${secondary}` : primary;
  }

  private renderFooter(): void {
    const s = this.viewState;

    if (s.kind === 'course_note') {
      const secs = s.durationMs ? (s.durationMs / 1000).toFixed(1) : '';
      const prefix = s.fromHistory ? '历史缓存 · ' : s.generated ? 'AI 生成 · ' : '';
      const primary = `${prefix}${s.note.sections.length} 个章节${secs ? ` · ${secs}s` : ''}`;
      const secondary = s.usage?.totalTokens ? `${s.usage.totalTokens} tokens` : '';
      this.setFooterStats(primary, secondary);
      const isEditingAnySection = this.courseNoteEditingSectionIndex >= 0;
      this.footerActions.innerHTML = this.renderFooterMoreControls({
        editLabel: isEditingAnySection ? '编辑中' : '编辑',
        editTitle: '编辑当前章节内容（支持直接改写/删除正文、板书公式并保留高清截图）',
        editActive: isEditingAnySection,
        copyTitle: '复制课程总结为带 B 站直跳外链的 Markdown',
        exportTitle: '导出课程总结为完整 .md 笔记文件',
        posterTitle: '生成 1080×1440 的课程总结分享海报 PNG'
      });
      return;
    }

    if (s.kind === 'loading' || s.kind === 'streaming') {
      this.footerMoreOpen = false;
      const charCount = s.kind === 'streaming' ? s.markdown.length : 0;
      this.setFooterStats(charCount > 0 ? '正在输出' : '处理中…', charCount > 0 ? `已生成 ${charCount} 字` : '');
      this.footerActions.innerHTML = `
        <button type="button" class="btn btn-danger btn-xs" data-action="abort">停止生成</button>
      `;
      return;
    }

    if (s.kind === 'done') {
      if (this.isEditingSummary) {
        this.footerMoreOpen = false;
        if (this.isSavingEdit) {
          this.setFooterStats('正在保存修改…');
          this.footerActions.innerHTML = `
            <button type="button" class="btn btn-primary btn-xs" disabled>保存中…</button>
          `;
          return;
        }
        this.setFooterStats(`自由编辑 · ${this.editDraftMarkdown.length} 字`, 'Ctrl+Enter 保存');
        this.footerActions.innerHTML = `
          <button type="button" class="btn btn-xs" data-action="cancel-edit">取消</button>
          <button type="button" class="btn btn-primary btn-xs" data-action="save-edit">保存修改</button>
        `;
        return;
      }

      const secs = (s.durationMs / 1000).toFixed(1);
      const cacheTag = s.fromHistory ? '历史缓存 · ' : '';
      const primary = `${cacheTag}${s.fromHistory ? '' : `${secs}s · `}${s.markdown.length} 字`;
      const secondary = s.usage?.totalTokens ? `${s.usage.totalTokens} tokens` : '';
      this.setFooterStats(primary, secondary);
      this.footerActions.innerHTML = this.renderFooterMoreControls({
        editLabel: '编辑',
        editTitle: '自由编辑 AI 总结正文（自动同步导图、导出与历史记录）',
        copyTitle: '复制带 B 站直跳时间戳外链的 Markdown（适配 Obsidian/Notion）',
        exportTitle: '下载包含 Frontmatter、外链时间戳与截帧图片的 .md 文件',
        posterTitle: '生成 1080×1440 的总结海报 PNG，可直接保存或分享到社交平台'
      });
      return;
    }

    this.footerMoreOpen = false;
    this.setFooterStats('Alt + S 开关面板');
    if (s.kind === 'error' && s.markdownSoFar) {
      this.footerActions.innerHTML = `
        <button type="button" class="btn btn-xs" data-action="copy-markdown">复制已生成</button>
        <button type="button" class="btn btn-primary btn-xs" data-action="regenerate">重试</button>
      `;
    } else {
      this.footerActions.innerHTML = '';
    }
  }

  private focusCourseNoteSectionEditor(sectionIndex: number): void {
    const editor = this.bodyEl.querySelector<HTMLElement>(
      `.cn-section-editor[data-cn-editor-section="${sectionIndex}"]`
    );
    if (!editor) return;
    this.courseNoteUserScrollLockUntil = Date.now() + 8000;
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const edRect = editor.getBoundingClientRect();
    const targetTop = Math.max(0, this.bodyEl.scrollTop + (edRect.top - bodyRect.top) - 16);
    if (targetTop > this.bodyEl.scrollTop + 1 && !this.chromeCollapsed) {
      this.setChromeCollapsed(true, true, false);
    }
    this.bodyEl.scrollTo({ top: targetTop, behavior: 'instant' });
    this.lastChromeScrollTop = this.bodyEl.scrollTop;
    const firstEditable =
      editor.querySelector<HTMLTextAreaElement>('textarea[data-cn-block-index]:not(:disabled)') ??
      editor.querySelector<HTMLInputElement>('[data-cn-field="title"]');
    firstEditable?.focus({ preventScroll: true });
  }

  private pickCurrentVisibleCourseSectionIndex(): number {
    if (this.viewState.kind !== 'course_note') return -1;
    const total = this.viewState.note.sections.length;
    if (total === 0) return -1;
    if (this.courseNoteEditingSectionIndex >= 0 && this.courseNoteEditingSectionIndex < total) {
      return this.courseNoteEditingSectionIndex;
    }
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const sections = Array.from(this.bodyEl.querySelectorAll<HTMLElement>('.cn-section[data-cn-section]'));
    for (const el of sections) {
      const r = el.getBoundingClientRect();
      if (r.bottom > bodyRect.top + 36 && r.top < bodyRect.bottom - 36) {
        const idx = Number(el.dataset.cnSection);
        if (Number.isInteger(idx) && idx >= 0 && idx < total) return idx;
      }
    }
    if (this.courseNoteActiveIndex >= 0 && this.courseNoteActiveIndex < total) {
      return this.courseNoteActiveIndex;
    }
    return 0;
  }

  private startSummaryEdit(): void {
    if (this.viewState.kind === 'course_note') {
      this.activeTab = 'summary';
      this.syncTabActiveClass();
      const targetIdx = this.pickCurrentVisibleCourseSectionIndex();
      if (targetIdx < 0) return;
      this.courseNoteEditingSectionIndex = targetIdx;
      this.courseNoteCollapsedIndices.delete(targetIdx);
      this.renderCourseNoteBody(this.viewState, true);
      this.renderFooter();
      this.focusCourseNoteSectionEditor(targetIdx);
      this.showToast(`正在编辑第 ${targetIdx + 1} 章（可改文字/板书公式，高清截图原样保留）`);
      return;
    }
    if (this.viewState.kind !== 'done') return;
    this.activeTab = 'summary';
    this.syncTabActiveClass();
    this.isEditingSummary = true;
    const key = this.currentEditKey();
    const stashed = key ? this.stashedEditDrafts.get(key) : undefined;
    if (stashed) {
      this.stashedEditDrafts.delete(key);
      this.editDraftMarkdown = stashed.draft;
      this.editBaselineMarkdown = stashed.baseline;
    } else {
      this.editDraftMarkdown = this.viewState.markdown;
      this.editBaselineMarkdown = this.viewState.markdown;
    }
    this.editDraftVideoKey = key;
    this.pendingScreenshotsDirty = false;
    this.updateChatBarVisibility();
    this.renderBody();
    this.renderFooter();
  }

  private async commitSummaryEdit(): Promise<void> {
    if (this.viewState.kind !== 'done' || !this.isEditingSummary || this.isSavingEdit) return;
    const ta = this.bodyEl.querySelector<HTMLTextAreaElement>('#summary-editor-textarea');
    const nextMarkdown = (ta ? ta.value : this.editDraftMarkdown).trim();
    if (!nextMarkdown) {
      this.showToast('总结内容不能为空，请保留内容或点击取消');
      return;
    }
    const editingState = this.viewState;
    this.isSavingEdit = true;
    ta?.setAttribute('readonly', '');
    this.renderFooter();
    let saved = false;
    try {
      saved = await this.callbacks.onSaveEditedMarkdown(nextMarkdown);
    } catch (err) {
      this.showToast(`保存失败：${err instanceof Error ? err.message : String(err)}（编辑稿仍保留，可重试）`);
    }
    this.isSavingEdit = false;
    // 保存期间若面板已切换到新任务/新摘要，不要用旧编辑稿覆盖新状态。
    if (!this.isEditingSummary || this.viewState !== editingState) return;
    const liveTa = this.bodyEl.querySelector<HTMLTextAreaElement>('#summary-editor-textarea');
    if (!saved) {
      liveTa?.removeAttribute('readonly');
      this.renderFooter();
      return;
    }
    const liveDraft = liveTa ? liveTa.value : this.editDraftMarkdown;
    this.viewState = {
      ...editingState,
      markdown: nextMarkdown
    };
    if (liveDraft.trim() !== nextMarkdown) {
      // 保存期间用户又继续输入：保留编辑态与最新草稿，绝不静默丢弃新输入
      const caret = liveTa ? { start: liveTa.selectionStart, end: liveTa.selectionEnd } : null;
      this.editDraftMarkdown = liveDraft;
      this.editBaselineMarkdown = nextMarkdown;
      this.dropStashedDraft();
      this.editDraftVideoKey = this.currentEditKey();
      this.renderBody();
      if (caret) {
        const nextTa = this.bodyEl.querySelector<HTMLTextAreaElement>('#summary-editor-textarea');
        if (nextTa) {
          nextTa.focus();
          try {
            nextTa.setSelectionRange(
              Math.min(caret.start, nextTa.value.length),
              Math.min(caret.end, nextTa.value.length)
            );
          } catch {
            // 忽略选区恢复异常
          }
        }
      }
      this.renderFooter();
      this.showToast('已保存上一版；保存期间的新改动仍在草稿中，请再次保存');
      return;
    }
    this.dropStashedDraft();
    this.isEditingSummary = false;
    this.editDraftMarkdown = '';
    this.editBaselineMarkdown = '';
    this.editDraftVideoKey = '';
    this.activeTab = 'summary';
    this.syncTabActiveClass();
    this.updateChatBarVisibility();
    this.renderBody();
    this.renderFooter();
  }

  private getCurrentMarkdownText(): string {
    if (this.viewState.kind === 'done') return this.viewState.markdown;
    if (this.viewState.kind === 'course_note') return courseNoteToMarkdown(this.viewState.note);
    if (this.viewState.kind === 'error') return this.viewState.markdownSoFar || '';
    return '';
  }

  private async copyMarkdownWithLinks(): Promise<void> {
    const text = this.getCurrentMarkdownText();
    if (!text) return;

    if (this.specialReport) {
      const reportMd = `# ${this.specialReport.title}\n\n> ${this.specialReport.badge} · ${this.specialReport.subtitle}\n\n${text.trim()}\n`;
      await this.writeClipboard(reportMd, `已复制${this.specialReport.badge}`);
      return;
    }

    const output = this.context
      ? buildExportMarkdown({
          meta: this.context,
          mode: this.currentMode,
          markdown: text,
          screenshots: this.screenshots,
          chatHistory: this.chatHistory,
          includeFrontmatter: false
        })
      : text;

    await this.writeClipboard(output, '已复制带 B 站直跳外链的笔记');
  }

  private downloadMarkdownFile(): void {
    const text =
      this.viewState.kind === 'course_note'
        ? courseNoteToMarkdown(this.viewState.note, { includeFrameImages: true })
        : this.getCurrentMarkdownText();
    if (!text) return;

    if (this.specialReport) {
      const reportMd = `---\ntitle: "${this.specialReport.title.replace(/"/g, '\\"')}"\ntype: "${this.specialReport.kind}"\ncreated: "${new Date().toISOString()}"\n---\n\n# ${this.specialReport.title}\n\n> ${this.specialReport.badge} · ${this.specialReport.subtitle}\n\n${text.trim()}\n`;
      const blob = new Blob([reportMd], { type: 'text/markdown;charset=utf-8' });
      this.triggerFileDownload(blob, `${sanitizeFilename(this.specialReport.title)}.md`);
      this.showToast(`已导出 ${this.specialReport.badge} .md 文件`);
      return;
    }

    if (!this.context) return;

    const fullMd = buildExportMarkdown({
      meta: this.context,
      mode: this.currentMode,
      markdown: text,
      screenshots: this.screenshots,
      chatHistory: this.chatHistory,
      includeFrontmatter: true
    });

    const blob = new Blob([fullMd], { type: 'text/markdown;charset=utf-8' });
    this.triggerFileDownload(blob, `${sanitizeFilename(this.context.title)}.md`);
    this.showToast('已导出完整 .md 笔记文件');
  }

  private updatePosterButtonState(): void {
    const btn = this.footerActions.querySelector<HTMLButtonElement>('button[data-action="export-poster"]');
    if (!btn) return;
    btn.disabled = this.posterGenerating;
    const labelEl = btn.querySelector<HTMLElement>('.footer-more-item-label');
    if (labelEl) {
      labelEl.textContent = this.posterGenerating ? '生成中…' : '分享海报';
    } else {
      btn.textContent = this.posterGenerating ? '生成中…' : '分享海报';
    }
  }

  private async downloadSummaryPoster(): Promise<void> {
    if (this.posterGenerating) return;
    const markdown = this.getCurrentMarkdownText();
    if (!markdown.trim()) {
      this.showToast('当前没有可生成海报的总结内容');
      return;
    }

    const activeCourseNote =
      !this.specialReport && this.viewState.kind === 'course_note' ? this.viewState.note : undefined;
    const rawNoteTitle = activeCourseNote?.title?.trim() || '';
    const useCourseTitle =
      Boolean(rawNoteTitle) && !/^(?:视频总结|课程总结|学习笔记)$/.test(rawNoteTitle);
    const title = this.specialReport?.title || (useCourseTitle ? rawNoteTitle : this.context?.title) || '视频总结';
    const profile = this.profiles.find((p) => p.id === this.activeProfileId) ?? this.profiles[0];
    const profileLabel = profile ? `${profile.name} · ${profile.model || '未填模型'}` : undefined;
    const stateModelLabel =
      !this.specialReport &&
      (this.viewState.kind === 'done' || this.viewState.kind === 'course_note')
        ? this.viewState.modelLabel
        : undefined;
    const modelLabel = stateModelLabel || profileLabel;
    let sourceLabel: string | undefined;
    let videoUrl: string | undefined;
    if (this.specialReport) {
      sourceLabel = this.specialReport.badge;
    } else if (this.context) {
      const baseSourceLabel =
        this.context.source === 'asr'
          ? this.context.hasTimestamps === false
            ? 'ASR 语音转写'
            : '语音转写'
          : this.context.source === 'subtitle'
            ? '原文字幕'
            : '简介 · 热评';
      sourceLabel = activeCourseNote
        ? this.context.totalPages > 1
          ? `P${this.context.page} · 课程总结`
          : `课程总结 · ${baseSourceLabel}`
        : baseSourceLabel;
      if (this.context.bvid) {
        const page = this.context.page && this.context.page > 1 ? `?p=${this.context.page}` : '';
        videoUrl = `https://www.bilibili.com/video/${this.context.bvid}${page}`;
      }
    }

    this.posterGenerating = true;
    this.updatePosterButtonState();
    try {
      this.showToast('正在生成分享海报…');
      const blob = await renderSummaryPoster({
        markdown,
        title,
        courseNote: activeCourseNote,
        ownerName: this.specialReport ? undefined : this.context?.ownerName,
        durationSec: this.specialReport ? undefined : this.context?.duration,
        modelLabel,
        sourceLabel,
        url: videoUrl
      });
      this.triggerFileDownload(blob, `${sanitizeFilename(title)}-分享海报.png`);
      this.showToast('已导出分享海报 PNG（1080×1440）');
    } catch (err) {
      this.showToast(err instanceof Error ? `海报生成失败：${err.message}` : '海报生成失败');
    } finally {
      this.posterGenerating = false;
      this.updatePosterButtonState();
    }
  }

  private async copyTranscript(): Promise<void> {
    if (!this.context || this.context.subtitles.length === 0) return;
    const text = buildPlainSubtitleText(this.context.subtitles, {
      includeTimestamps: this.context.hasTimestamps !== false,
      bilingual: true
    });
    await this.writeClipboard(text, `已复制 ${this.context.subtitles.length} 条字幕`);
  }

  private downloadSubtitlesSrt(): void {
    if (!this.context || this.context.subtitles.length === 0) return;
    if (this.context.hasTimestamps === false) {
      this.showToast('当前为无时间轴纯文本，请改用「导出 .txt」');
      return;
    }
    const srt = buildSrtSubtitleText(this.context.subtitles, { bilingual: true });
    const blob = new Blob([srt], { type: 'application/x-subrip;charset=utf-8' });
    this.triggerFileDownload(blob, `${sanitizeFilename(this.context.title)}.srt`);
    this.showToast(`已导出 ${this.context.subtitles.length} 条 .srt 字幕`);
  }

  private downloadSubtitlesTxt(): void {
    if (!this.context || this.context.subtitles.length === 0) return;
    const txt = buildPlainSubtitleText(this.context.subtitles, {
      includeTimestamps: this.context.hasTimestamps !== false,
      bilingual: true
    });
    const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
    this.triggerFileDownload(blob, `${sanitizeFilename(this.context.title)}.txt`);
    this.showToast(`已导出 ${this.context.subtitles.length} 条 .txt 讲稿`);
  }

  private triggerFileDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private async writeClipboard(text: string, okMsg: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(okMsg);
      return;
    } catch {
      // 回退到 execCommand；必须检查返回值，失败时绝不能谎报成功
    }
    let copied = false;
    let ta: HTMLTextAreaElement | null = null;
    try {
      ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      copied = typeof document.execCommand === 'function' && document.execCommand('copy') === true;
    } catch {
      copied = false;
    } finally {
      ta?.remove();
    }
    this.showToast(copied ? okMsg : '复制失败，请手动选中文本复制（或检查浏览器剪贴板权限）');
  }
}
