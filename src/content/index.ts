import {
  computeCourseNoteFrameWindows,
  courseNoteToMarkdown,
  ensureCourseNoteVideoFrames,
  extractReadableHistoryMarkdown,
  isLegacyMarkdownClassroomNote,
  locateCourseNoteFrameSlot,
  parseCourseNoteReply,
  setCourseNoteVideoFrame,
  type CourseNote
} from '../shared/course-note-model';
import { captureCourseFramesOffscreenHd, cropStoryboardFramesInPage } from './course-frames';
import { sliceAudioForVadAsr } from './audio-vad';
import { BrowseAssistantController } from './browse-assistant';
import { ToolbarButtonController } from './button';
import { canMutateBiliAppDom, waitForBiliAppSafeToMutate } from './dom-guard';
import { SummaryDrawer } from './drawer';
import { FloatingChatWidget, FLOATING_CHAT_HOST_ID } from './floating-chat';
import {
  AbLoopController,
  PlayerProgressMarkers,
  SponsorSkipOverlay,
  batchCaptureHdVideoFrames,
  captureCurrentVideoFrame,
  captureCurrentVideoFrameSilent,
  detectBiliDarkTheme,
  findPlayingBiliVideoElements,
  getCurrentPlayerDuration,
  getCurrentPlayerTime,
  observeSpaUrlChange,
  seekAndCaptureVideoFrame,
  seekBiliPlayer,
  subscribePlayerTime,
  type MediaLikeElement
} from './player';
import { getCanonicalVideoKey, getVideoKey, parseBiliVideoUrl } from './url';
import {
  addScreenshot,
  deleteScreenshot,
  loadScreenshots,
  updateScreenshot
} from './screenshot-store';
import type { SaveScreenshotsResult } from './screenshot-store';
import { buildBiliVideoUrl, extractChapterMarkers } from '../shared/export';
import {
  BOOKMARKS_STORAGE_KEY,
  HISTORY_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  addBookmarkItem,
  clearBookmarks,
  clearHistory,
  deleteBookmarkItem,
  deleteHistoryEntry,
  findHistoryByVideoAndMode,
  getActiveProfile,
  loadBookmarks,
  loadHistory,
  loadSettings,
  normalizeSettings,
  patchSettings,
  updateBookmarkNote,
  upsertHistoryEntry
} from '../shared/storage';
import { formatSeconds } from '../shared/time';
import { TRUNCATED_OUTPUT_NOTICE } from '../shared/truncation';
import {
  formatDefaultModeSummary,
  getSummaryModeVariantKey,
  normalizeCustomPromptPresetId,
  resolveDefaultModeSyncAction
} from '../shared/presets';
import type {
  ChatTurn,
  ClientPortMessage,
  CustomPromptPresetId,
  ExtensionSettings,
  ScreenshotNote,
  ServerPortMessage,
  SummaryHistoryEntry,
  SummaryMode,
  SummaryModeGroup,
  TokenUsage,
  TranslateSubtitlesResult,
  VideoContext,
  VideoIdentifier
} from '../shared/types';

interface CachedSummary {
  context: VideoContext;
  markdown: string;
  durationMs: number;
  usage?: TokenUsage;
  fromHistory?: boolean;
  modelLabel?: string;
}

/**
 * DONE 消息的 additive 字段：服务端未返回 finish_reason 时为 true（旧后台未透传时视为 false）。
 * 仅在 incomplete && !truncated 时用于温和提示，不参与截断判断。
 */
function isIncompleteDone(msg: ServerPortMessage): boolean {
  return msg.type === 'DONE' && (msg as { incomplete?: boolean }).incomplete === true;
}

class BiliAiSummaryController {
  private settings: ExtensionSettings | null = null;
  private currentMode: SummaryMode = 'standard';
  private currentModeGroup: SummaryModeGroup = 'browse';
  private activeCustomPromptPresetId: CustomPromptPresetId = '';
  /** 当抽屉正展示旧总结时用户在设置页改了默认模式，记为待同步，切到下个视频自动生效。 */
  private pendingDefaultModeSync = false;
  private activeProfileId = '';
  private currentVideo: VideoIdentifier | null = null;

  private port: chrome.runtime.Port | null = null;
  private chatPort: chrome.runtime.Port | null = null;
  private historyQaPort: chrome.runtime.Port | null = null;
  private isGenerating = false;
  private streamBuffer = '';
  private currentContext: VideoContext | null = null;
  private currentSpecialReportKind: 'series' | 'compare' | null = null;
  private currentModelLabel = '';
  private currentSummaryDurationMs = 0;
  private currentSummaryUsage: TokenUsage | undefined;
  private chatHistory: ChatTurn[] = [];
  private chatStreamBuffer = '';
  private historyQaTurns: ChatTurn[] = [];
  private historyQaStreamBuffer = '';
  private screenshotsByVideo = new Map<string, ScreenshotNote[]>();
  private screenshotLoadedKeys = new Set<string>();
  private screenshotLoadingPromises = new Map<string, Promise<ScreenshotNote[]>>();
  private screenshotViewKey = '';
  private screenshotViewVersion = 0;
  private screenshotMutationQueues = new Map<string, Promise<void>>();
  /** ss{seasonId} 占位页 → 本会话解析出的 canonical ep{epId} 映射（用于回退/前进时命中同一份缓存与截图） */
  private seasonCanonicalKeys = new Map<string, string>();

  private cache = new Map<string, CachedSummary>();
  private buttonCtrl: ToolbarButtonController;
  private drawer: SummaryDrawer;
  private floatingChat: FloatingChatWidget;
  private floatingPausedVideos: MediaLikeElement[] = [];
  private progressMarkers: PlayerProgressMarkers;
  private sponsorSkipOverlay: SponsorSkipOverlay;
  private abLoopCtrl: AbLoopController;
  private browseAssistant: BrowseAssistantController;
  private videoUiMounted = false;
  private hydrationAbortCtrl: AbortController | null = null;
  private courseFrameHydrateToken = 0;
  private courseAutoHdAbortCtrl: AbortController | null = null;
  private courseHdAbortCtrl: AbortController | null = null;
  private lastSilentHdUpgradeAt = 0;

  constructor() {
    this.buttonCtrl = new ToolbarButtonController(
      () => {
        void this.handleTriggerClick();
      },
      () => {
        this.floatingChat?.refreshPosition();
      }
    );
    this.progressMarkers = new PlayerProgressMarkers(
      (seconds) => {
        const res = seekBiliPlayer(seconds);
        if (res.ok) {
          this.drawer.showToast(`已跳转至 ${formatSeconds(seconds)}`);
        }
      },
      (sectionIndex) => {
        this.drawer.focusCourseNoteSection(sectionIndex);
      }
    );

    this.sponsorSkipOverlay = new SponsorSkipOverlay((seconds) => {
      seekBiliPlayer(seconds);
    });

    this.abLoopCtrl = new AbLoopController((state) => {
      this.drawer.setAbLoopState(state);
      const dur = getCurrentPlayerDuration() || this.currentContext?.duration || 0;
      this.progressMarkers.renderAbLoop(state.startSec, state.endSec, dur);
    });

    this.browseAssistant = new BrowseAssistantController();

    this.floatingChat = new FloatingChatWidget({
      onExpand: () => {
        this.pauseVideoForFloatingChat();
        if (this.currentContext && this.currentSpecialReportKind === null && !this.isGenerating) {
          this.floatingChat.setSummaryStatus({ kind: 'ready' });
          return;
        }
        if (this.isGenerating) {
          return;
        }
        this.floatingChat.setSummaryStatus({
          kind: 'loading',
          message: '正在连接扩展后台并读取视频信息…'
        });
        void this.startSummary({ forceRefresh: false, allowFallback: false });
      },
      onCollapse: () => {
        this.resumeVideoFromFloatingChat();
      },
      onInputInteract: () => {
        this.pauseVideoForFloatingChat();
      },
      onRequestSummary: () => {
        if (this.isGenerating) return;
        this.floatingChat.setSummaryStatus({
          kind: 'loading',
          message: '正在连接扩展后台并读取视频信息…'
        });
        void this.startSummary({ forceRefresh: false, allowFallback: false });
      },
      onOpenFullDrawer: () => {
        if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
          void document.exitFullscreen().catch(() => undefined);
        }
        this.floatingChat.collapse();
        this.drawer.mount();
        this.syncTheme();
        this.drawer.open();
        this.syncButtonState();
      },
      onOpenOptions: () => {
        void chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' });
      },
      onSendChat: (question, images) => {
        this.resumeVideoFromFloatingChat();
        void this.handleSendChat(question, images, 'floating');
      },
      onClearChat: () => {
        this.abortChatStream();
        this.chatHistory = [];
        this.syncChatState([], null);
        this.drawer.showToast('已清空追问对话');
        this.floatingChat.showToast('已清空追问对话');
      },
      onSeek: (seconds) => {
        const res = seekBiliPlayer(seconds);
        if (res.ok) {
          this.floatingChat.showToast(`已跳转至 ${formatSeconds(seconds)}`);
        } else if (res.reason === 'out_of_range' && res.actualDuration) {
          this.floatingChat.showToast(
            `时间点 ${formatSeconds(seconds)} 超出当前视频时长（${formatSeconds(res.actualDuration)}）`
          );
        } else {
          this.floatingChat.showToast('未找到视频播放器，无法跳转');
        }
      },
      onCaptureCurrentFrame: async () => {
        try {
          const frame = await captureCurrentVideoFrame(960, 0.85);
          return { dataUrl: frame.dataUrl, label: frame.label };
        } catch (err) {
          this.floatingChat.showToast(
            err instanceof Error ? err.message : '当前视频暂无法直接截帧'
          );
          return null;
        }
      }
    });

    this.drawer = new SummaryDrawer({
      onClose: () => this.closeDrawer(),
      onOpenOptions: (section) => {
        void chrome.runtime.sendMessage({
          type: 'OPEN_OPTIONS',
          ...(section ? { section } : {})
        });
      },
      onRegenerate: ({ allowFallback, useAsr }) => {
        const targetVideo = this.getForeignTargetVideoIfNeeded();
        void this.startSummary({ forceRefresh: true, allowFallback, useAsr, targetVideo });
      },
      onAbort: () => this.abortActiveStream(),
      onModeChange: (mode, group) => {
        this.currentMode = mode;
        this.currentModeGroup = group;
        this.pendingDefaultModeSync = false;
        const targetVideo = this.getForeignTargetVideoIfNeeded();
        void this.startSummary({
          forceRefresh: false,
          allowFallback: this.currentContext?.source === 'fallback',
          useAsr: this.currentContext?.source === 'asr',
          targetVideo
        });
      },
      onCustomPromptPresetChange: (presetId, group) => {
        this.activeCustomPromptPresetId = normalizeCustomPromptPresetId(presetId);
        this.currentMode = 'custom';
        if (group) this.currentModeGroup = group;
        this.pendingDefaultModeSync = false;
        if (this.settings) this.settings.customPromptPresetId = this.activeCustomPromptPresetId;
        void patchSettings({ customPromptPresetId: this.activeCustomPromptPresetId });
        const targetVideo = this.getForeignTargetVideoIfNeeded();
        if (this.currentContext || targetVideo) {
          void this.startSummary({
            forceRefresh: false,
            allowFallback: this.currentContext?.source === 'fallback',
            useAsr: this.currentContext?.source === 'asr',
            targetVideo
          });
        }
      },
      onProfileChange: (profileId) => {
        this.activeProfileId = profileId;
        if (this.settings) {
          this.settings.activeProfileId = profileId;
        }
        void patchSettings({ activeProfileId: profileId });
        const targetVideo = this.getForeignTargetVideoIfNeeded();
        void this.startSummary({
          forceRefresh: true,
          allowFallback: this.currentContext?.source === 'fallback',
          useAsr: this.currentContext?.source === 'asr',
          targetVideo
        });
      },
      onSeek: (seconds) => {
        if (
          this.currentSpecialReportKind === null &&
          this.currentContext &&
          !this.isViewingCurrentPageVideo()
        ) {
          const targetUrl = buildBiliVideoUrl(this.currentContext, seconds);
          window.open(targetUrl, '_blank', 'noopener,noreferrer');
          this.drawer.showToast(`已在新标签打开该视频 ${formatSeconds(seconds)}`);
          return;
        }
        const res = seekBiliPlayer(seconds);
        if (res.ok) {
          this.drawer.showToast(`已跳转至 ${formatSeconds(seconds)}`);
        } else if (res.reason === 'out_of_range' && res.actualDuration) {
          this.drawer.showToast(
            `时间点 ${formatSeconds(seconds)} 超出当前视频时长（${formatSeconds(res.actualDuration)}）`
          );
        } else {
          this.drawer.showToast('未找到视频播放器，无法跳转');
        }
      },
      onWidthCommit: (width) => {
        if (this.settings) {
          this.settings.drawerWidth = width;
        }
        void patchSettings({ drawerWidth: width });
      },
      onFloatCommit: (rect) => {
        try {
          if (rect) {
            void chrome.storage.local.set({ bili_ai_summary_drawer_float_v1: rect });
          } else {
            void chrome.storage.local.remove('bili_ai_summary_drawer_float_v1');
          }
        } catch {
          // 扩展上下文失效等异常下仅保留当次内存态
        }
      },
      onSendChat: (question, images) => {
        void this.handleSendChat(question, images, 'drawer');
      },
      onClearChat: () => {
        this.abortChatStream();
        this.chatHistory = [];
        this.syncChatState([], null);
        this.drawer.showToast('已清空追问对话');
      },
      onCaptureScreenshot: () => {
        void this.handleCaptureScreenshot();
      },
      onDeleteScreenshot: (id) => {
        this.handleDeleteScreenshot(id);
      },
      onUpdateScreenshotCaption: (id, caption) => {
        this.handleUpdateScreenshotCaption(id, caption);
      },
      onUpdateScreenshotImage: (id, dataUrl) => {
        this.handleUpdateScreenshotImage(id, dataUrl);
      },
      onSaveEditedMarkdown: (markdown) => this.handleSaveEditedMarkdown(markdown),
      onReturnCurrentVideo: () => {
        this.currentSpecialReportKind = null;
        this.drawer.setForeignHistory(false);
        void this.startSummary({ forceRefresh: false, allowFallback: false });
      },
      onAbSetStartNow: () => {
        const t = getCurrentPlayerTime();
        if (t === null) {
          this.drawer.showToast('未检测到正在播放的视频');
          return;
        }
        this.abLoopCtrl.setStart(t);
        this.drawer.showToast(`已设循环起点 A：${formatSeconds(t)}`);
      },
      onAbSetEndNow: () => {
        const t = getCurrentPlayerTime();
        if (t === null) {
          this.drawer.showToast('未检测到正在播放的视频');
          return;
        }
        this.abLoopCtrl.setEnd(t);
        const st = this.abLoopCtrl.getState();
        this.drawer.showToast(
          `已开启 A-B 循环：${formatSeconds(st.startSec ?? 0)} → ${formatSeconds(st.endSec ?? t)}`
        );
      },
      onAbSetManualRange: (startSec, endSec) => {
        if (startSec === null || endSec === null) return;
        this.abLoopCtrl.setRange(startSec, endSec, true);
        this.drawer.showToast(
          `已开启 A-B 循环：${formatSeconds(startSec)} → ${formatSeconds(endSec)}`
        );
      },
      onAbToggle: () => {
        const ok = this.abLoopCtrl.toggleEnabled();
        if (!ok) {
          this.drawer.showToast('请先设置有效的起点 A 与终点 B');
          return;
        }
        const st = this.abLoopCtrl.getState();
        this.drawer.showToast(st.enabled ? '已恢复 A-B 区间循环' : '已暂停 A-B 区间循环');
      },
      onAbClear: () => {
        this.abLoopCtrl.clear();
        this.drawer.showToast('已清除 A-B 循环区间');
      },
      onAbLoopSegment: (startSec, endSec) => {
        this.abLoopCtrl.setRange(startSec, endSec, true);
        this.drawer.showToast(
          `已开启单句循环：${formatSeconds(startSec)} → ${formatSeconds(endSec)}`
        );
      },
      onSendHistoryQa: (question) => {
        void this.handleSendHistoryQa(question);
      },
      onClearHistoryQa: () => {
        this.abortHistoryQaStream();
        this.historyQaTurns = [];
        this.drawer.setHistoryQaState([], null, '', []);
        this.drawer.showToast('已清空跨视频问答记录');
      },
      onTranslateSubtitles: () => {
        void this.handleTranslateSubtitles();
      },
      onRequestHistory: () => {
        void this.refreshHistoryList();
      },
      onDeleteHistory: (key) => {
        void this.handleDeleteHistory(key);
      },
      onClearHistory: () => {
        void this.handleClearHistory();
      },
      onOpenHistoryEntry: (entry) => {
        this.openHistoryEntryInDrawer(entry);
      },
      onSwitchPart: (page) => {
        this.navigateToPart(page);
      },
      onGenerateSeriesSummary: () => {
        void this.handleGenerateSeriesSummary();
      },
      onRequestBookmarks: () => {
        void this.refreshBookmarksList();
      },
      onAddBookmark: (payload) => {
        void this.handleAddBookmark(payload);
      },
      onUpdateBookmarkNote: (id, note) => {
        void this.handleUpdateBookmarkNote(id, note);
      },
      onDeleteBookmark: (id) => {
        void this.handleDeleteBookmark(id);
      },
      onClearBookmarks: () => {
        void this.handleClearBookmarks();
      },
      onCompareHistoryEntries: (entries) => {
        void this.handleCompareHistoryEntries(entries);
      },
      onSaveCourseNote: (note) => this.handleSaveCourseNote(note),
      onCaptureCourseFrame: (opts) => this.handleCaptureCourseFrame(opts),
      onBatchCaptureCourseFrames: () => {
        void this.handleBatchCaptureCourseFrames();
      },
      onConsumeScreenshots: (ids) => this.handleConsumeScreenshots(ids)
    });
  }

  public async init(): Promise<void> {
    await this.refreshSettings();
    void this.refreshBookmarksList();
    this.currentVideo = parseBiliVideoUrl(window.location.href);
    if (this.currentVideo) {
      void this.activateScreenshotView(getCanonicalVideoKey(this.currentVideo));
    }
    this.bindGlobalEvents();

    // 先注册 SPA 路由与播放器进度监听，避免等待水合期间漏掉路由变化
    observeSpaUrlChange((nextUrl) => {
      this.browseAssistant.onUrlChanged();
      this.handleUrlChange(nextUrl);
    });

    subscribePlayerTime((currentTime, isPlaying) => {
      this.drawer.highlightSubtitleAt(currentTime);
      this.drawer.onPlayerTime(currentTime, isPlaying);
      this.sponsorSkipOverlay.onPlayerTime(currentTime);
      this.maybeSilentUpgradeCourseFrameAtTime(currentTime);
    });

    // 播放页外（首页/搜索/收藏夹/稍后再看）与播放页右侧推荐均支持防标题党速览与清库存
    // BrowseAssistantController 已改造为 100% 位于 documentElement 的 Shadow DOM 悬停徽章，零写入 #app 内部 DOM
    if (document.readyState === 'loading') {
      await new Promise<void>((resolve) => {
        window.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
      });
    }
    this.browseAssistant.start(this.settings?.enableBrowsePreview ?? true);

    if (this.currentVideo) {
      // 严守 B 站 Vue SSR 水合与 #biliMainHeader 客户端微前端完成门禁（无超时强行放行后门）
      this.scheduleVideoUiMount();
    }
  }

  private scheduleVideoUiMount(): void {
    if (this.videoUiMounted) {
      this.buttonCtrl.ensureMounted();
      return;
    }
    this.hydrationAbortCtrl?.abort();
    const ctrl = new AbortController();
    this.hydrationAbortCtrl = ctrl;

    void waitForBiliAppSafeToMutate({
      requireVideoReady: true,
      settleDelayMs: 450,
      signal: ctrl.signal
    }).then((safe) => {
      if (!safe || ctrl.signal.aborted || !this.currentVideo) return;
      if (!canMutateBiliAppDom({ requireVideoReady: true })) return;
      this.ensureVideoUiMounted();
    });
  }

  private ensureVideoUiMounted(): void {
    if (!canMutateBiliAppDom({ requireVideoReady: true })) {
      this.scheduleVideoUiMount();
      return;
    }
    if (this.videoUiMounted) {
      this.buttonCtrl.ensureMounted();
      return;
    }
    this.videoUiMounted = true;
    this.drawer.mount();
    this.floatingChat.mount();
    this.floatingChat.setEnabled(this.settings?.enableFloatingChat ?? true);
    this.floatingChat.setIdleOpacity(this.settings?.floatingChatIdleOpacity ?? 0.45);
    this.floatingChat.setVisible(Boolean(this.currentVideo));
    this.drawer.setFloatingChatEnabled(this.settings?.enableFloatingChat ?? true);
    this.buttonCtrl.start();
    this.syncTheme();
    this.syncButtonState();
  }

  private async refreshSettings(): Promise<void> {
    const loaded = await loadSettings();
    const isFirst = this.settings === null;
    this.settings = loaded;
    this.activeProfileId = loaded.activeProfileId;
    if (isFirst) {
      this.currentMode = loaded.defaultMode;
      this.currentModeGroup = loaded.defaultModeGroup;
      this.activeCustomPromptPresetId = loaded.customPromptPresetId;
    }
    this.drawer.setProfiles(loaded.profiles, loaded.activeProfileId);
    this.drawer.setCustomTemplates(loaded.customTemplates, this.activeCustomPromptPresetId);
    this.drawer.setMode(this.currentMode, this.currentModeGroup);
    this.drawer.setWidth(loaded.drawerWidth);
    this.drawer.setFloatingChatEnabled(loaded.enableFloatingChat);
    this.floatingChat.setEnabled(loaded.enableFloatingChat);
    this.floatingChat.setIdleOpacity(loaded.floatingChatIdleOpacity);
    try {
      const floatData = await chrome.storage.local.get('bili_ai_summary_drawer_float_v1');
      const savedRect = floatData.bili_ai_summary_drawer_float_v1 as
        | { left?: unknown; top?: unknown; height?: unknown }
        | undefined;
      if (
        savedRect &&
        typeof savedRect.left === 'number' &&
        Number.isFinite(savedRect.left) &&
        typeof savedRect.top === 'number' &&
        Number.isFinite(savedRect.top) &&
        typeof savedRect.height === 'number' &&
        Number.isFinite(savedRect.height)
      ) {
        this.drawer.setFloatRect({
          left: savedRect.left,
          top: savedRect.top,
          height: savedRect.height
        });
      }
    } catch {
      // 忽略异常回退右侧停靠
    }
    this.syncTheme();
  }

  private syncTheme(): void {
    const pref = this.settings?.theme ?? 'auto';
    const dark = pref === 'dark' ? true : pref === 'light' ? false : detectBiliDarkTheme();
    this.drawer.setDarkTheme(dark);
    this.floatingChat.setDarkTheme(dark);
  }

  private syncChatState(
    history: ChatTurn[],
    streamingText: string | null,
    statusText = ''
  ): void {
    this.drawer.setChatState(history, streamingText, statusText);
    this.floatingChat.setChatState(history, streamingText, statusText);
  }

  private pauseVideoForFloatingChat(): void {
    if (!(this.settings?.floatingChatAutoPause ?? false)) return;
    const playing = findPlayingBiliVideoElements();
    if (playing.length === 0) return;
    for (const videoEl of playing) {
      try {
        videoEl.pause?.();
        if (!this.floatingPausedVideos.includes(videoEl)) {
          this.floatingPausedVideos.push(videoEl);
        }
      } catch {
        // 忽略播放器暂停异常
      }
    }
  }

  private resumeVideoFromFloatingChat(): void {
    if (this.floatingPausedVideos.length === 0) return;
    const targets = this.floatingPausedVideos;
    this.floatingPausedVideos = [];
    for (const videoEl of targets) {
      if (!videoEl.isConnected || !videoEl.paused || typeof videoEl.play !== 'function') continue;
      try {
        const p = videoEl.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // 忽略自动播放策略异常
      }
    }
  }

  private bindGlobalEvents(): void {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes[BOOKMARKS_STORAGE_KEY]) {
        void this.refreshBookmarksList();
      }
      if (changes[HISTORY_STORAGE_KEY]) {
        void this.refreshHistoryList();
      }
      if (!changes[SETTINGS_STORAGE_KEY]) return;
      const prev = this.settings;
      const next = normalizeSettings(changes[SETTINGS_STORAGE_KEY].newValue);

      if (prev) {
        const prevProfile = getActiveProfile(prev, this.activeProfileId);
        const nextProfile = getActiveProfile(next, next.activeProfileId);
        const generationConfigChanged =
          prevProfile.model !== nextProfile.model ||
          prevProfile.baseUrl !== nextProfile.baseUrl ||
          prev.customPrompt !== next.customPrompt ||
          JSON.stringify(prev.customTemplates) !== JSON.stringify(next.customTemplates) ||
          prev.customPromptPresetId !== next.customPromptPresetId ||
          prev.maxContentChars !== next.maxContentChars ||
          prev.detectSponsorSegments !== next.detectSponsorSegments ||
          prev.enableCommentCrossCheck !== next.enableCommentCrossCheck;
        if (generationConfigChanged) {
          this.cache.clear();
        }
        if (!next.enableProgressMarkers) {
          this.progressMarkers.clearChapters();
        }
        this.sponsorSkipOverlay.setEnabled(next.enableSponsorSkipPrompt);
        this.browseAssistant.setEnabled(next.enableBrowsePreview);
        this.drawer.setFloatingChatEnabled(next.enableFloatingChat);
        this.floatingChat.setEnabled(next.enableFloatingChat);
        this.floatingChat.setIdleOpacity(next.floatingChatIdleOpacity);
        if (next.enableFloatingChat && this.currentVideo && this.videoUiMounted) {
          this.floatingChat.setVisible(true);
        }
      }

      this.settings = next;
      this.activeProfileId = next.activeProfileId;
      this.drawer.setProfiles(next.profiles, next.activeProfileId);
      this.drawer.rememberGroupDefaultMode(next.defaultModeGroup, next.defaultMode);

      if (prev) {
        const syncAction = resolveDefaultModeSyncAction({
          prevGroup: prev.defaultModeGroup,
          prevMode: prev.defaultMode,
          prevCustomPresetId: prev.customPromptPresetId,
          nextGroup: next.defaultModeGroup,
          nextMode: next.defaultMode,
          nextCustomPresetId: next.customPromptPresetId,
          isGenerating: this.isGenerating,
          drawerOpen: this.drawer.getIsOpen(),
          viewStateKind: this.drawer.getViewStateKind()
        });
        if (syncAction === 'apply_now') {
          this.currentMode = next.defaultMode;
          this.currentModeGroup = next.defaultModeGroup;
          if (next.defaultMode === 'custom') {
            this.activeCustomPromptPresetId = next.customPromptPresetId;
          }
          this.pendingDefaultModeSync = false;
          this.drawer.setMode(this.currentMode, this.currentModeGroup);
          if (this.drawer.getIsOpen()) {
            this.drawer.showToast(
              `已同步默认模式：${formatDefaultModeSummary(
                this.currentModeGroup,
                this.currentMode,
                this.activeCustomPromptPresetId,
                next.customTemplates
              )}`
            );
          }
        } else if (syncAction === 'defer_until_next_video') {
          this.pendingDefaultModeSync = true;
        }
      }

      // 模板列表始终实时同步；当前选中 ID 仍跟随本页正在展示/生成的结果（已被删则自动回退首项）。
      this.drawer.setCustomTemplates(next.customTemplates, this.activeCustomPromptPresetId);
      this.drawer.setWidth(next.drawerWidth);
      this.syncTheme();
      this.syncButtonState();
    });

    document.addEventListener('fullscreenchange', () => {
      this.floatingChat.syncMountTarget();
      if (document.fullscreenElement && this.drawer.getIsOpen()) {
        this.closeDrawer();
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (document.getElementById('bili-ai-image-editor-host')) {
          return;
        }
        if (this.floatingChat.isExpanded()) {
          e.preventDefault();
          e.stopPropagation();
          if (!this.floatingChat.dismissLightbox()) {
            this.floatingChat.collapse();
          }
          return;
        }
        if (this.drawer.getIsOpen()) {
          if (this.drawer.dismissCourseFrameLightbox()) {
            return;
          }
          if (this.drawer.isTocOpen()) {
            this.drawer.closeTocPopover();
            return;
          }
          if (this.drawer.isFooterMoreOpen()) {
            this.drawer.closeFooterMore();
            return;
          }
          if (this.drawer.isModeMenuOpen()) {
            this.drawer.closeModeMenu(true);
            return;
          }
          if (this.drawer.isEditing()) {
            this.drawer.cancelEditing();
            this.drawer.showToast('已取消编辑');
            return;
          }
          this.closeDrawer();
          return;
        }
      }

      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'q') {
        if (!this.currentVideo || !(this.settings?.enableFloatingChat ?? true)) return;
        const activeEl = document.activeElement as HTMLElement | null;
        const activeTag = (activeEl?.tagName || '').toLowerCase();
        const isInFloatingChat = activeEl?.id === FLOATING_CHAT_HOST_ID;
        const isEditable =
          !isInFloatingChat &&
          (activeTag === 'input' || activeTag === 'textarea' || Boolean(activeEl?.isContentEditable));
        if (isEditable) return;

        e.preventDefault();
        this.floatingChat.mount();
        this.floatingChat.setVisible(true);
        this.syncTheme();
        this.floatingChat.toggle();
        return;
      }

      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 's') {
        if (!this.currentVideo) return;
        const activeTag = (document.activeElement?.tagName || '').toLowerCase();
        const isEditable =
          activeTag === 'input' ||
          activeTag === 'textarea' ||
          (document.activeElement as HTMLElement | null)?.isContentEditable;
        if (isEditable) return;

        e.preventDefault();
        void this.handleTriggerClick();
      }
    });
  }

  private getModeVariantKey(
    mode: SummaryMode = this.currentMode,
    presetId: CustomPromptPresetId = this.activeCustomPromptPresetId,
    group: SummaryModeGroup = this.currentModeGroup
  ): string {
    return getSummaryModeVariantKey(mode, presetId, group);
  }

  private getCacheKey(video: VideoIdentifier): string {
    // 当前页（尤其 ss 番剧链接，上下文已带真实 epId）优先用 canonical key，避免把缓存写在 ss 占位 key 下。
    const key = video === this.currentVideo ? this.resolveCurrentVideoKey() : getCanonicalVideoKey(video);
    return `${key}::${this.getModeVariantKey()}::${this.activeProfileId}`;
  }

  /**
   * 当前页面视频的 canonical key：ss 链接在拿到 CONTEXT_READY（context.epId）后升级为 ep{epId}；
   * 只有当 currentContext 确实属于当前番剧占位页时才借用它的 epId，避免把外来历史/对比上下文错算到当前页。
   */
  private resolveCurrentVideoKey(): string {
    const v = this.currentVideo;
    if (!v) return '';
    const ctx = this.currentContext;
    if (v.seasonId && !v.epId && !v.bvid) {
      if (ctx?.epId) {
        return getCanonicalVideoKey(v, { epId: ctx.epId, bvid: ctx.bvid, aid: ctx.aid, page: ctx.page });
      }
      // 本会话已由 CONTEXT_READY 解析过的 ss 占位页：沿用记忆的 canonical ep key（回退/前进不丢缓存与截图）
      const alias = this.seasonCanonicalKeys.get(getCanonicalVideoKey(v));
      if (alias) return alias;
    }
    return getCanonicalVideoKey(v);
  }

  private getContextVideoKey(ctx: VideoContext | null): string {
    if (!ctx) return '';
    if (ctx.epId) return `ep${ctx.epId}`;
    return `${ctx.bvid || `av${ctx.aid || 0}`}#p${ctx.page || 1}`;
  }

  private isViewingCurrentPageVideo(): boolean {
    if (this.currentSpecialReportKind !== null) return false;
    if (!this.currentContext || !this.currentVideo) return true;
    const pageKey = this.resolveCurrentVideoKey();
    const ctxKey = this.getContextVideoKey(this.currentContext);
    if (!pageKey || !ctxKey) return true;
    return pageKey === ctxKey;
  }

  private getForeignTargetVideoIfNeeded(): VideoIdentifier | undefined {
    if (
      this.currentSpecialReportKind !== null ||
      !this.currentContext ||
      this.isViewingCurrentPageVideo()
    ) {
      return undefined;
    }
    if (this.currentContext.epId) {
      return { epId: this.currentContext.epId, page: this.currentContext.page || 1 };
    }
    if (this.currentContext.bvid) {
      return { bvid: this.currentContext.bvid, page: this.currentContext.page || 1 };
    }
    return undefined;
  }

  private applyProgressMarkers(markdown: string, duration: number): void {
    if (this.currentContext?.hasTimestamps === false) {
      this.progressMarkers.clearChapters();
      this.sponsorSkipOverlay.reset();
      return;
    }
    const markers = extractChapterMarkers(markdown, duration);
    if (this.settings?.enableProgressMarkers) {
      this.progressMarkers.render(markers, duration);
    } else {
      this.progressMarkers.clearChapters();
    }
    this.sponsorSkipOverlay.setEnabled(this.settings?.enableSponsorSkipPrompt ?? true);
    this.sponsorSkipOverlay.setSegments(markers);
  }

  private handleUrlChange(nextUrl: string): void {
    const nextVideo = parseBiliVideoUrl(nextUrl);
    const prevKey = this.currentVideo ? getVideoKey(this.currentVideo) : '';
    const nextKey = nextVideo ? getVideoKey(nextVideo) : '';

    if (prevKey === nextKey) return;

    this.abortActiveStream(true);
    this.abortChatStream();
    this.abortCourseFrameTasks();
    this.progressMarkers.clear();
    this.sponsorSkipOverlay.reset();
    this.abLoopCtrl.clear();
    this.currentSpecialReportKind = null;
    // 不直接 cancelEditing：让 setSpecialReport/setContext 先把未保存草稿按视频/专题暂存，切回时可恢复
    this.drawer.setForeignHistory(false);
    this.drawer.setSpecialReport(null);
    this.currentVideo = nextVideo;
    this.currentContext = null;
    this.streamBuffer = '';
    this.chatHistory = [];
    this.floatingPausedVideos = [];
    this.floatingChat.resetForVideoChange();
    this.syncChatState([], null);

    if (nextVideo) {
      if (this.pendingDefaultModeSync && this.settings) {
        this.currentMode = this.settings.defaultMode;
        this.currentModeGroup = this.settings.defaultModeGroup;
        if (this.currentMode === 'custom') {
          this.activeCustomPromptPresetId = this.settings.customPromptPresetId;
        }
        this.pendingDefaultModeSync = false;
        this.drawer.setMode(this.currentMode, this.currentModeGroup);
        this.drawer.setCustomPromptPresetId(this.activeCustomPromptPresetId);
      }
      this.scheduleVideoUiMount();
      const videoKey = getCanonicalVideoKey(nextVideo);
      void this.activateScreenshotView(videoKey);
      const cached = this.cache.get(this.getCacheKey(nextVideo));
      if (cached) {
        this.currentContext = cached.context;
        this.currentModelLabel = cached.modelLabel || '';
        this.floatingChat.setSummaryStatus({ kind: 'ready' });
        const resolvedKey = this.getContextVideoKey(cached.context);
        if (resolvedKey && resolvedKey !== videoKey) {
          // ss 链接命中已解析为 ep 的缓存：把截图视图切到 canonical ep key
          void this.activateScreenshotView(resolvedKey);
        }
        this.drawer.setContext(cached.context);
        if (this.currentMode === 'classroom' && this.trySetClassroomCourseNote(cached.markdown, {
          durationMs: cached.durationMs,
          usage: cached.usage,
          fromHistory: cached.fromHistory,
          modelLabel: cached.modelLabel
        }, true, true)) {
          // handled
        } else {
          this.drawer.setState({
            kind: 'done',
            markdown: cached.markdown,
            durationMs: cached.durationMs,
            usage: cached.usage,
            fromHistory: cached.fromHistory,
            modelLabel: cached.modelLabel
          });
          this.applyProgressMarkers(cached.markdown, cached.context.duration);
        }
      } else {
        this.drawer.setContext(null);
        this.drawer.setState({ kind: 'idle' });
        this.floatingChat.setSummaryStatus({ kind: 'idle' });
      }
      this.buttonCtrl.ensureMounted();
      this.buttonCtrl.setVisible(true);
      this.floatingChat.setVisible(true);
    } else {
      this.hydrationAbortCtrl?.abort();
      this.hydrationAbortCtrl = null;
      this.closeDrawer();
      this.buttonCtrl.setVisible(false);
      this.floatingChat.setVisible(false);
    }

    this.syncButtonState();
  }

  private async handleTriggerClick(): Promise<void> {
    if (this.drawer.getIsOpen()) {
      this.closeDrawer();
      return;
    }

    this.drawer.mount();
    this.syncTheme();
    this.drawer.open();
    this.syncButtonState();

    if (this.isGenerating) {
      return;
    }

    await this.startSummary({ forceRefresh: false, allowFallback: false });
  }

  private closeDrawer(): void {
    this.drawer.close();
    this.syncButtonState();
  }

  private syncButtonState(): void {
    if (this.isGenerating) {
      this.buttonCtrl.setState('loading');
      return;
    }
    if (this.drawer.getIsOpen()) {
      this.buttonCtrl.setState('open');
      return;
    }
    if (this.currentVideo && this.cache.has(this.getCacheKey(this.currentVideo))) {
      this.buttonCtrl.setState('ready');
      return;
    }
    this.buttonCtrl.setState('idle');
  }

  private abortActiveStream(silent = false): void {
    if (this.port) {
      try {
        if (!silent) {
          const msg: ClientPortMessage = { type: 'ABORT' };
          this.port.postMessage(msg);
        }
        this.port.disconnect();
      } catch {
        // 忽略已断开端口异常
      }
      this.port = null;
    }

    if (this.isGenerating) {
      this.isGenerating = false;
      if (!silent) {
        if (this.streamBuffer.trim()) {
          this.drawer.setState({
            kind: 'error',
            message: '已手动停止生成。',
            markdownSoFar: this.streamBuffer
          });
        } else {
          this.drawer.setState({ kind: 'idle' });
        }
      }
      this.syncButtonState();
    }
  }

  private abortChatStream(): void {
    if (this.chatPort) {
      try {
        this.chatPort.postMessage({ type: 'ABORT' } satisfies ClientPortMessage);
        this.chatPort.disconnect();
      } catch {
        // 忽略
      }
      this.chatPort = null;
    }
    this.chatStreamBuffer = '';
  }

  /**
   * 学习模式 · 标准模式：把模型返回的课程总结 JSON 解析成结构化课程总结视图。
   * - 新生成（allowLegacyMarkdown=false）：非 JSON 或缺 sections 时显式报错，绝不静默降级为普通 Markdown；
   * - 历史/缓存回看（allowLegacyMarkdown=true）：仅对 v0.3.6 之前保存的旧版纯 Markdown 历史返回 false 温和兼容，
   *   损坏/截断的 JSON 同样显式报错。
   */
  private buildCourseNoteParseErrorMessage(reason: 'not-json' | 'invalid-format', truncated = false): string {
    if (truncated) {
      return '模型输出达到最大 Token 上限而被截断，导致「课程总结」JSON 未闭合。请在设置中适当调大最大输出 Token（建议 ≥ 6144）后点击「重新尝试」。';
    }
    if (reason === 'not-json') {
      return '模型未按「课程总结」JSON 模板输出（未检测到合法 JSON 对象），已阻止静默降级。请点击「重新尝试」，或切换到更擅长结构化输出的模型 / 学习自定义模式。';
    }
    return '模型返回的「课程总结」JSON 缺少有效的章节结构（sections 为空或格式不符），已阻止静默降级。请点击「重新尝试」或切换模型。';
  }

  private abortCourseFrameTasks(): void {
    this.courseFrameHydrateToken += 1;
    if (this.courseAutoHdAbortCtrl) {
      this.courseAutoHdAbortCtrl.abort();
      this.courseAutoHdAbortCtrl = null;
    }
    if (this.courseHdAbortCtrl) {
      this.courseHdAbortCtrl.abort();
      this.courseHdAbortCtrl = null;
    }
    this.drawer.setCourseNoteFrameActivity({ hdProgress: null, hydratingFrames: false });
  }

  private trySetClassroomCourseNote(
    markdown: string,
    extras: { durationMs?: number; usage?: TokenUsage; fromHistory?: boolean; modelLabel?: string },
    updateMarkers = true,
    allowLegacyMarkdown = false,
    truncated = false
  ): boolean {
    this.abortCourseFrameTasks();
    const parsed = parseCourseNoteReply(
      markdown,
      {
        bvid: this.currentContext?.bvid,
        cid: this.currentContext?.cid
      },
      { preserveLocalMeta: allowLegacyMarkdown }
    );
    if (!parsed.ok) {
      if (allowLegacyMarkdown && isLegacyMarkdownClassroomNote(markdown)) {
        return false;
      }
      this.progressMarkers.clearChapters();
      this.drawer.setState({
        kind: 'error',
        message: this.buildCourseNoteParseErrorMessage(parsed.reason, truncated),
        markdownSoFar: markdown || undefined
      });
      return true;
    }
    // 自动补齐缺失的视频画面槽位（对齐官方课程总结「图 + 文 + 板书」版式）
    const preparedNote = ensureCourseNoteVideoFrames(parsed.note);
    this.drawer.setState({
      kind: 'course_note',
      note: preparedNote,
      generated: true,
      ...extras
    });
    if (updateMarkers) {
      this.progressMarkers.renderCourseNotePoints(preparedNote.sections, this.currentContext?.duration ?? 0);
      void this.autoPopulateCourseNoteFrames(preparedNote);
    } else {
      this.progressMarkers.clearChapters();
    }
    return true;
  }

  /**
   * 后台静默自动填图（两层架构，全程零打断用户正在看的主播放器）：
   * 1. 首选离屏高清直出：拉取 720P/1080P MP4 Range 流，在隐藏离屏 <video> 中按板书可读性评分
   *    自动挑出“板书写完、清晰无遮挡”的 1280×720 原画帧并渐进上屏（同时自动升级历史里的旧模糊预览图）；
   * 2. 兜底雪碧图预览：仅当离屏高清流不可用（如版权/大会员受限）且仍有空槽位时，自动回退 videoshot 雪碧图。
   */
  private async autoPopulateCourseNoteFrames(note: CourseNote): Promise<void> {
    const ctx = this.currentContext;
    if (!ctx || (!ctx.bvid && !ctx.epId) || !this.isViewingCurrentPageVideo()) return;

    const allWindows = computeCourseNoteFrameWindows(note, ctx.duration);
    const pendingWindows = allWindows
      .map((w) => {
        const sec = note.sections[w.sectionIndex];
        const blk = sec?.blocks[w.blockIndex];
        if (!sec || !blk || blk.type !== 'video_frame') return null;
        // 空槽位 或 旧版低清雪碧图槽位 均自动升级为 1280px 高清原画
        if (blk.src && blk.frameQuality !== 'storyboard') return null;
        return {
          ...w,
          sectionTitle: sec.title,
          origTimestampMs: blk.timestampMs,
          alt: blk.alt
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (pendingWindows.length === 0) return;

    const token = ++this.courseFrameHydrateToken;
    const abortCtrl = new AbortController();
    this.courseAutoHdAbortCtrl = abortCtrl;
    this.drawer.setCourseNoteFrameActivity({ hydratingFrames: true });

    const hdCapturedKeys = new Set<string>();
    let latestUpdated = note;
    let totalSavedChanges = 0;

    try {
      // 第一优先级：离屏 1280×720 原画高清智能挑帧（不碰主播放器！若历史记录缺失 cid，由后台按 bvid+page / epId 自动反查）
      const streamRes = (await chrome.runtime.sendMessage({
        type: 'FETCH_COURSE_HD_STREAM',
        bvid: ctx.bvid || undefined,
        cid: ctx.cid > 0 ? ctx.cid : undefined,
        epId: ctx.epId,
        page: ctx.page
      })) as import('../shared/types').FetchCourseHdStreamResult | undefined;

      if (token !== this.courseFrameHydrateToken || this.currentContext !== ctx || abortCtrl.signal.aborted) {
        return;
      }

      if (streamRes?.resolvedCid && streamRes.resolvedCid > 0 && ctx.cid <= 0) {
        ctx.cid = streamRes.resolvedCid;
      }

      if (streamRes?.ok && streamRes.urls?.length) {
        let remaining = pendingWindows.length;
        const hdRes = await captureCourseFramesOffscreenHd(
          streamRes.urls,
          pendingWindows.map((w) => ({
            key: w.key,
            targetSec: w.targetSec,
            windowStartSec: w.windowStartSec,
            windowEndSec: w.windowEndSec
          })),
          (key, hit) => {
            if (token !== this.courseFrameHydrateToken || this.currentContext !== ctx) return;
            const win = pendingWindows.find((w) => w.key === key);
            if (!win) return;
            const live = this.drawer.getCourseNote() ?? latestUpdated;
            const located = locateCourseNoteFrameSlot(live, win);
            if (!located) return;
            const curBlk = live.sections[located.sectionIndex]?.blocks[located.blockIndex];
            // 若期间用户已手动替换成自己的高清图，则尊重用户修改不覆盖
            if (!curBlk || curBlk.type !== 'video_frame' || (curBlk.src && curBlk.frameQuality === 'hd')) {
              return;
            }
            const applied = setCourseNoteVideoFrame(live, located.sectionIndex, located.blockIndex, {
              src: hit.src,
              timestampMs: hit.matchedSeconds * 1000,
              frameQuality: 'hd'
            });
            if (applied.ok) {
              latestUpdated = applied.note;
              hdCapturedKeys.add(key);
              totalSavedChanges++;
              remaining = Math.max(0, remaining - 1);
              this.drawer.updateCourseNoteInPlace(latestUpdated, {
                hydratingFrames: remaining > 0,
                updatedFrame: located
              });
            }
          },
          abortCtrl.signal,
          { maxWidth: 1280, quality: 0.86 }
        );
        if (hdRes.captured < pendingWindows.length && !abortCtrl.signal.aborted) {
          console.warn('[bili-ai-summary] 离屏高清截帧未全部成功:', {
            captured: hdRes.captured,
            failed: hdRes.failed,
            streamLoaded: hdRes.streamLoaded,
            diagnostics: hdRes.diagnostics
          });
        }
      } else if (!abortCtrl.signal.aborted) {
        console.warn('[bili-ai-summary] 未获取到高清截帧流，将回退预览帧:', streamRes?.error || '无返回');
      }

      if (token !== this.courseFrameHydrateToken || this.currentContext !== ctx || abortCtrl.signal.aborted) {
        return;
      }

      // 第二优先级（兜底）：仅对仍无画面的空槽位回退 B 站 videoshot 雪碧图预览
      const liveAfterHd = this.drawer.getCourseNote() ?? latestUpdated;
      const stillEmpty = pendingWindows.filter((w) => {
        if (hdCapturedKeys.has(w.key)) return false;
        const located = locateCourseNoteFrameSlot(liveAfterHd, w);
        if (!located) return false;
        const blk = liveAfterHd.sections[located.sectionIndex]?.blocks[located.blockIndex];
        return Boolean(blk && blk.type === 'video_frame' && !blk.src);
      });

      if (stillEmpty.length > 0 && ctx.bvid && ctx.cid > 0) {
        const res = (await chrome.runtime.sendMessage({
          type: 'FETCH_COURSE_STORYBOARD_FRAMES',
          bvid: ctx.bvid,
          cid: ctx.cid,
          targets: stillEmpty.map((t) => ({ key: t.key, seconds: t.targetSec }))
        })) as import('../shared/types').FetchCourseStoryboardFramesResult | undefined;

        if (token !== this.courseFrameHydrateToken || this.currentContext !== ctx) return;
        if (res?.ok) {
          const cropped = await cropStoryboardFramesInPage(res);
          if (token !== this.courseFrameHydrateToken || this.currentContext !== ctx) return;
          let updated = this.drawer.getCourseNote() ?? latestUpdated;
          for (const target of stillEmpty) {
            const hit = cropped.get(target.key);
            if (!hit) continue;
            const located = locateCourseNoteFrameSlot(updated, target);
            if (!located) continue;
            const blk = updated.sections[located.sectionIndex]?.blocks[located.blockIndex];
            if (!blk || blk.type !== 'video_frame' || blk.src) continue;
            const applied = setCourseNoteVideoFrame(updated, located.sectionIndex, located.blockIndex, {
              src: hit.src,
              frameQuality: 'storyboard'
            });
            if (applied.ok) {
              updated = applied.note;
              totalSavedChanges++;
              this.drawer.updateCourseNoteInPlace(updated, { updatedFrame: located });
            }
          }
          latestUpdated = updated;
        }
      }

      if (token !== this.courseFrameHydrateToken || this.currentContext !== ctx) return;
      this.drawer.setCourseNoteFrameActivity({ hydratingFrames: false });
      if (totalSavedChanges > 0) {
        void this.handleSaveCourseNote(this.drawer.getCourseNote() ?? latestUpdated);
      }
    } catch {
      if (token === this.courseFrameHydrateToken) {
        this.drawer.setCourseNoteFrameActivity({ hydratingFrames: false });
      }
    } finally {
      if (this.courseAutoHdAbortCtrl === abortCtrl) {
        this.courseAutoHdAbortCtrl = null;
      }
    }
  }

  /** 播放自然经过章节截图时刻（±2s）时，零跳转无感把雪碧图预览帧升级为 1280px 清晰原画板书。 */
  private maybeSilentUpgradeCourseFrameAtTime(currentTime: number): void {
    if (this.courseHdAbortCtrl || this.courseAutoHdAbortCtrl) return;
    if (this.currentMode !== 'classroom' || !this.drawer.getIsOpen() || !this.isViewingCurrentPageVideo()) return;
    const now = Date.now();
    if (now - this.lastSilentHdUpgradeAt < 1600) return;

    const note = this.drawer.getCourseNote();
    if (!note) return;

    let hitSection = -1;
    let hitBlock = -1;
    for (let si = 0; si < note.sections.length; si++) {
      const blocks = note.sections[si].blocks;
      for (let bi = 0; bi < blocks.length; bi++) {
        const blk = blocks[bi];
        if (blk.type !== 'video_frame' || blk.frameQuality === 'hd') continue;
        if (typeof blk.timestampMs !== 'number') continue;
        const targetSec = blk.timestampMs / 1000;
        if (Math.abs(currentTime - targetSec) <= 2.0) {
          hitSection = si;
          hitBlock = bi;
          break;
        }
      }
      if (hitSection >= 0) break;
    }
    if (hitSection < 0) return;

    const captured = captureCurrentVideoFrameSilent(1280, 0.88);
    if (!captured) return;
    this.lastSilentHdUpgradeAt = now;

    const applied = setCourseNoteVideoFrame(note, hitSection, hitBlock, {
      src: captured.dataUrl,
      frameQuality: 'hd'
    });
    if (!applied.ok) return;
    this.drawer.updateCourseNoteInPlace(applied.note, {
      updatedFrame: { sectionIndex: hitSection, blockIndex: hitBlock }
    });
    void this.handleSaveCourseNote(applied.note);
  }

  /** 一键为当前课程总结全部章节批量截取 1280px 清晰原画板书：优先离屏无感截取（不打断播放），兜底主播放器截取并自动恢复位置。 */
  private async handleBatchCaptureCourseFrames(): Promise<void> {
    if (this.courseHdAbortCtrl) {
      this.courseHdAbortCtrl.abort();
      this.drawer.showToast('已停止批量高清截帧');
      return;
    }
    if (!this.currentVideo || this.currentSpecialReportKind !== null || !this.isViewingCurrentPageVideo()) {
      this.drawer.showToast('请先返回当前播放视频的课程总结再使用高清截帧');
      return;
    }
    const note = this.drawer.getCourseNote();
    if (!note) return;

    const allWindows = computeCourseNoteFrameWindows(note, this.currentContext?.duration);
    const allSlots = allWindows.map((w) => {
      const sec = note.sections[w.sectionIndex];
      const blk = sec?.blocks[w.blockIndex];
      return {
        ...w,
        sectionTitle: sec?.title || '',
        origTimestampMs: blk?.type === 'video_frame' ? blk.timestampMs : undefined,
        alt: blk?.type === 'video_frame' ? blk.alt : undefined,
        seconds: w.targetSec,
        isHd: Boolean(blk && blk.type === 'video_frame' && blk.src && blk.frameQuality === 'hd')
      };
    });
    if (allSlots.length === 0) {
      this.drawer.showToast('当前课程总结没有可截取的时间点画面');
      return;
    }
    const pending = allSlots.filter((s) => !s.isHd);
    const targets = pending.length > 0 ? pending : allSlots;

    if (this.courseAutoHdAbortCtrl) {
      this.courseAutoHdAbortCtrl.abort();
      this.courseAutoHdAbortCtrl = null;
    }

    const ctrl = new AbortController();
    this.courseHdAbortCtrl = ctrl;
    this.drawer.setCourseNoteFrameActivity({ hdProgress: { done: 0, total: targets.length } });

    let latestNote = note;
    let doneCount = 0;
    let capturedCount = 0;
    const capturedKeys = new Set<string>();
    const ctx = this.currentContext;

    try {
      // 1. 优先尝试离屏 1280×720 高清智能挑帧（不跳转、不暂停主播放器；历史记录缺失 cid 时由后台自动解析）
      if (ctx && (ctx.bvid || ctx.epId)) {
        const streamRes = (await chrome.runtime.sendMessage({
          type: 'FETCH_COURSE_HD_STREAM',
          bvid: ctx.bvid || undefined,
          cid: ctx.cid > 0 ? ctx.cid : undefined,
          epId: ctx.epId,
          page: ctx.page
        })) as import('../shared/types').FetchCourseHdStreamResult | undefined;

        if (streamRes?.resolvedCid && streamRes.resolvedCid > 0 && ctx.cid <= 0) {
          ctx.cid = streamRes.resolvedCid;
        }

        if (!ctrl.signal.aborted && streamRes?.ok && streamRes.urls?.length) {
          this.drawer.showToast(`正在离屏抽取 ${targets.length} 张 720P/1080P 高清板书（不打断当前播放）…`);
          await captureCourseFramesOffscreenHd(
            streamRes.urls,
            targets.map((t) => ({
              key: t.key,
              targetSec: t.targetSec,
              windowStartSec: t.windowStartSec,
              windowEndSec: t.windowEndSec
            })),
            (key, hit) => {
              const slot = targets.find((t) => t.key === key);
              if (!slot) return;
              doneCount++;
              const live = this.drawer.getCourseNote() ?? latestNote;
              const located = locateCourseNoteFrameSlot(live, slot);
              if (!located) {
                this.drawer.setCourseNoteFrameActivity({ hdProgress: { done: doneCount, total: targets.length } });
                return;
              }
              capturedCount++;
              capturedKeys.add(key);
              const applied = setCourseNoteVideoFrame(live, located.sectionIndex, located.blockIndex, {
                src: hit.src,
                timestampMs: hit.matchedSeconds * 1000,
                frameQuality: 'hd'
              });
              if (applied.ok) {
                latestNote = applied.note;
                this.drawer.updateCourseNoteInPlace(latestNote, {
                  hdProgress: { done: doneCount, total: targets.length },
                  updatedFrame: located
                });
              }
            },
            ctrl.signal,
            { maxWidth: 1280, quality: 0.88 }
          );
        }
      }

      // 2. 若仍有未完成槽位，兜底从当前主 <video> 精准定位截 1280px 原画并自动恢复播放位置
      const remaining = targets.filter((t) => !capturedKeys.has(t.key));
      let usedMainPlayer = false;
      if (remaining.length > 0 && !ctrl.signal.aborted) {
        usedMainPlayer = true;
        if (capturedCount === 0) {
          this.drawer.showToast(`开始为 ${remaining.length} 个章节截取 1280px 原画板书（完成后自动恢复原播放位置）…`);
        }
        await batchCaptureHdVideoFrames(
          remaining.map((t) => ({ key: t.key, seconds: t.seconds })),
          (key, frame) => {
            const slot = remaining.find((t) => t.key === key);
            if (!slot) return;
            doneCount++;
            const live = this.drawer.getCourseNote() ?? latestNote;
            const located = locateCourseNoteFrameSlot(live, slot);
            if (!located) {
              this.drawer.setCourseNoteFrameActivity({ hdProgress: { done: doneCount, total: targets.length } });
              return;
            }
            capturedCount++;
            const applied = setCourseNoteVideoFrame(live, located.sectionIndex, located.blockIndex, {
              src: frame.dataUrl,
              frameQuality: 'hd'
            });
            if (applied.ok) {
              latestNote = applied.note;
              this.drawer.updateCourseNoteInPlace(latestNote, {
                hdProgress: { done: doneCount, total: targets.length },
                updatedFrame: located
              });
            }
          },
          ctrl.signal
        );
      }

      this.courseHdAbortCtrl = null;
      this.drawer.setCourseNoteFrameActivity({ hdProgress: null });
      if (capturedCount > 0) {
        await this.handleSaveCourseNote(latestNote);
        this.drawer.showToast(
          ctrl.signal.aborted
            ? `已保存已截取的 ${capturedCount} 张原画高清板书`
            : usedMainPlayer
              ? `已完成 ${capturedCount} 张 1280px 原画高清板书截帧，播放位置已恢复`
              : `已完成 ${capturedCount} 张高清原画板书智能选帧`
        );
      } else if (!ctrl.signal.aborted) {
        this.drawer.showToast('未能截取到清晰画面，请确认视频已正常加载且未受版权截帧限制');
      }
    } catch (err) {
      this.courseHdAbortCtrl = null;
      this.drawer.setCourseNoteFrameActivity({ hdProgress: null });
      this.drawer.showToast(err instanceof Error ? err.message : '批量高清截帧失败');
    }
  }

  private async startSummary(opts: {
    forceRefresh: boolean;
    allowFallback: boolean;
    useAsr?: boolean;
    targetVideo?: VideoIdentifier;
  }): Promise<void> {
    this.currentVideo = parseBiliVideoUrl(window.location.href);
    const video = opts.targetVideo ?? this.currentVideo;
    if (!video) {
      this.drawer.setState({
        kind: 'error',
        message: '未能识别当前页面的哔哩哔哩视频编号，请确认当前处于视频/番剧播放页。'
      });
      return;
    }

    if (!this.settings) {
      await this.refreshSettings();
    }

    const currentPageKey = this.resolveCurrentVideoKey();
    const videoKey =
      opts.targetVideo && opts.targetVideo !== this.currentVideo
        ? getCanonicalVideoKey(opts.targetVideo)
        : currentPageKey || (video ? getCanonicalVideoKey(video) : '');
    const isForeignTarget = Boolean(
      opts.targetVideo &&
        currentPageKey &&
        videoKey !== currentPageKey &&
        !(this.currentVideo?.seasonId && !this.currentVideo.epId && opts.targetVideo.epId)
    );
    const cacheKey = this.getCacheKey(video);
    const requestMode = this.currentMode;
    const requestModeGroup = this.currentModeGroup;
    const requestPreset = this.activeCustomPromptPresetId;
    const modeVariant = this.getModeVariantKey(requestMode, requestPreset, requestModeGroup);
    this.currentSpecialReportKind = null;
    void this.activateScreenshotView(videoKey);

    if (!opts.forceRefresh) {
      // 1. 优先命中内存缓存
      const cached = this.cache.get(cacheKey);
      if (cached) {
        this.currentContext = cached.context;
        this.streamBuffer = cached.markdown;
        this.currentModelLabel = cached.modelLabel || '';
        this.currentSummaryDurationMs = cached.durationMs;
        this.currentSummaryUsage = cached.usage;
        this.drawer.setContext(cached.context);
        this.drawer.setForeignHistory(isForeignTarget);
        this.floatingChat.setSummaryStatus({ kind: 'ready' });
        if (requestMode === 'classroom' && this.trySetClassroomCourseNote(cached.markdown, {
          durationMs: cached.durationMs,
          usage: cached.usage,
          fromHistory: cached.fromHistory,
          modelLabel: cached.modelLabel
        }, !isForeignTarget, true)) {
          this.syncButtonState();
          return;
        }
        this.drawer.setState({
          kind: 'done',
          markdown: cached.markdown,
          durationMs: cached.durationMs,
          usage: cached.usage,
          fromHistory: cached.fromHistory,
          modelLabel: cached.modelLabel
        });
        if (!isForeignTarget) {
          this.applyProgressMarkers(cached.markdown, cached.context.duration);
        } else {
          this.progressMarkers.clearChapters();
        }
        this.syncButtonState();
        return;
      }

      // 2. 命中本地持久化历史缓存，秒开免重复消耗 Token
      const saved = await findHistoryByVideoAndMode(videoKey, requestMode, requestPreset);
      if (saved) {
        const restoredContext: VideoContext = {
          bvid: saved.bvid,
          aid: 0,
          cid: saved.cid ?? 0,
          epId: saved.epId,
          title: saved.title,
          ownerName: saved.ownerName,
          duration: saved.duration,
          partTitle: saved.partTitle,
          page: saved.page,
          totalPages: 1,
          desc: '',
          tname: '',
          source: saved.source,
          subtitleCount: 0,
          subtitles: [],
          comments: [],
          truncated: false,
          isLoggedIn: true,
          formattedContent: ''
        };
        this.currentContext = restoredContext;
        this.streamBuffer = saved.markdown;
        this.currentModelLabel = saved.modelLabel;
        this.currentSummaryDurationMs = saved.durationMs;
        this.currentSummaryUsage = saved.usage;
        this.cache.set(cacheKey, {
          context: restoredContext,
          markdown: saved.markdown,
          durationMs: saved.durationMs,
          usage: saved.usage,
          fromHistory: true,
          modelLabel: saved.modelLabel
        });
        this.drawer.setContext(restoredContext);
        this.drawer.setForeignHistory(isForeignTarget);
        this.floatingChat.setSummaryStatus({ kind: 'ready' });
        if (requestMode === 'classroom' && this.trySetClassroomCourseNote(saved.markdown, {
          durationMs: saved.durationMs,
          usage: saved.usage,
          fromHistory: true,
          modelLabel: saved.modelLabel
        }, !isForeignTarget, true)) {
          this.syncButtonState();
          return;
        }
        this.drawer.setState({
          kind: 'done',
          markdown: saved.markdown,
          durationMs: saved.durationMs,
          usage: saved.usage,
          fromHistory: true,
          modelLabel: saved.modelLabel
        });
        if (!isForeignTarget) {
          this.applyProgressMarkers(saved.markdown, saved.duration);
        } else {
          this.progressMarkers.clearChapters();
        }
        this.syncButtonState();
        return;
      }
    }

    this.abortActiveStream(true);
    this.abortChatStream();
    this.chatHistory = [];
    this.syncChatState([], null);
    this.isGenerating = true;
    this.streamBuffer = '';
    this.currentContext = null;
    this.currentModelLabel = '';
    this.currentSummaryDurationMs = 0;
    this.currentSummaryUsage = undefined;
    this.drawer.setContext(null);
    this.drawer.setState({ kind: 'loading', message: '正在连接扩展后台并读取视频信息…' });
    this.floatingChat.setSummaryStatus({ kind: 'loading', message: '正在连接扩展后台并读取视频信息…' });
    this.syncButtonState();

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    } catch (err) {
      this.isGenerating = false;
      const errMsg = `扩展后台连接失败（如果刚刚重新加载过扩展，请刷新当前 B 站页面）：${err instanceof Error ? err.message : String(err)}`;
      this.drawer.setState({
        kind: 'error',
        message: errMsg
      });
      this.floatingChat.setSummaryStatus({ kind: 'error', message: errMsg });
      this.syncButtonState();
      return;
    }

    this.port = port;

    port.onDisconnect.addListener(() => {
      if (this.port === port) {
        this.port = null;
        if (this.isGenerating) {
          this.isGenerating = false;
          const errMsg = '后台连接意外中断，请重试。';
          this.drawer.setState({
            kind: 'error',
            message: errMsg,
            markdownSoFar: this.streamBuffer || undefined
          });
          this.floatingChat.setSummaryStatus({ kind: 'error', message: errMsg });
          this.syncButtonState();
        }
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.port !== port) return;
      const msg = raw as ServerPortMessage;

      switch (msg.type) {
        case 'STATUS':
          if (this.streamBuffer.length === 0) {
            this.drawer.setState({ kind: 'loading', message: msg.message });
            this.floatingChat.setSummaryStatus({ kind: 'loading', message: msg.message });
          }
          break;

        case 'NEED_LOCAL_VAD':
          void (async () => {
            try {
              const slices = await sliceAudioForVadAsr(msg.audioBase64);
              if (this.port !== port) return;
              port.postMessage({
                type: 'VAD_SLICES_READY',
                requestId: msg.requestId,
                slices
              } satisfies ClientPortMessage);
            } catch (err) {
              if (this.port !== port) return;
              port.postMessage({
                type: 'VAD_SLICES_READY',
                requestId: msg.requestId,
                slices: [],
                fallbackPlain: true,
                error: err instanceof Error ? err.message : String(err)
              } satisfies ClientPortMessage);
            }
          })();
          break;

        case 'NEED_FALLBACK_CONFIRM':
          this.isGenerating = false;
          this.cleanupPort(port);
          this.drawer.setState({
            kind: 'need_fallback',
            videoMeta: msg.videoMeta,
            isLoggedIn: msg.isLoggedIn,
            asrConfigured: msg.asrConfigured,
            reason: msg.reason
          });
          this.floatingChat.setSummaryStatus({
            kind: 'need_fallback',
            message: msg.reason
          });
          this.syncButtonState();
          break;

        case 'CONTEXT_READY':
          this.currentContext = msg.context;
          this.currentModelLabel = msg.modelLabel;
          if (
            !isForeignTarget &&
            this.currentVideo?.seasonId &&
            !this.currentVideo.epId &&
            !this.currentVideo.bvid &&
            msg.context.epId
          ) {
            // ss 占位链接已解析出真实集数：记住 canonical key，并把历史/截图/缓存的归属切到 ep{epId}
            const canonicalKey = this.getContextVideoKey(msg.context);
            this.seasonCanonicalKeys.set(getCanonicalVideoKey(this.currentVideo), canonicalKey);
            if (canonicalKey) void this.activateScreenshotView(canonicalKey);
          }
          this.drawer.setContext(msg.context);
          this.drawer.setForeignHistory(isForeignTarget);
          this.drawer.setState({
            kind: 'streaming',
            markdown: '',
            statusMessage: `正在使用 ${msg.modelLabel} 生成总结…`
          });
          this.floatingChat.setSummaryStatus({
            kind: 'loading',
            message: `正在使用 ${msg.modelLabel} 生成总结…`
          });
          break;

        case 'CHUNK':
          this.streamBuffer += msg.delta;
          if (requestMode === 'classroom') {
            const progMsg = `正在按「课程总结」模板生成… 已生成 ${this.streamBuffer.length} 字`;
            this.drawer.setState({
              kind: 'loading',
              message: progMsg
            });
            this.floatingChat.setSummaryStatus({ kind: 'loading', message: progMsg });
          } else {
            this.drawer.setState({
              kind: 'streaming',
              markdown: this.streamBuffer
            });
            this.floatingChat.setSummaryStatus({
              kind: 'loading',
              message: `正在生成总结上下文… 已生成 ${this.streamBuffer.length} 字`
            });
          }
          break;

        case 'DONE':
          this.isGenerating = false;
          this.cleanupPort(port);
          this.currentSummaryDurationMs = msg.durationMs;
          this.currentSummaryUsage = msg.usage;
          if (requestMode === 'classroom') {
            const classroomParsed = parseCourseNoteReply(this.streamBuffer, {
              bvid: this.currentContext?.bvid,
              cid: this.currentContext?.cid
            });
            if (!classroomParsed.ok) {
              // 坏 JSON / 非 JSON：不写入缓存与历史，显式报错且保留原文方便排查
              const errMsg = this.buildCourseNoteParseErrorMessage(classroomParsed.reason, Boolean(msg.truncated));
              this.progressMarkers.clearChapters();
              this.drawer.setState({
                kind: 'error',
                message: errMsg,
                markdownSoFar: this.streamBuffer || undefined
              });
              this.floatingChat.setSummaryStatus({ kind: 'error', message: errMsg });
              this.syncButtonState();
              break;
            }
          }
          if (this.currentContext) {
            const actualVideoKey = this.getContextVideoKey(this.currentContext) || videoKey;
            // 以 canonical key 落内存缓存；ss 占位页流程里启动时的 cacheKey 可能是 ss{seasonId}
            const canonicalCacheKey = `${actualVideoKey}::${modeVariant}::${this.activeProfileId}`;
            if (canonicalCacheKey !== cacheKey) {
              this.cache.delete(cacheKey);
            }
            this.cache.set(canonicalCacheKey, {
              context: this.currentContext,
              markdown: this.streamBuffer,
              durationMs: msg.durationMs,
              usage: msg.usage,
              modelLabel: this.currentModelLabel || undefined
            });
            if (!isForeignTarget) {
              if (requestMode !== 'classroom') {
                this.applyProgressMarkers(this.streamBuffer, this.currentContext.duration);
              }
            } else {
              this.progressMarkers.clearChapters();
            }

            const entry: SummaryHistoryEntry = {
              key: `${actualVideoKey}::${modeVariant}`,
              videoKey: actualVideoKey,
              bvid: this.currentContext.bvid,
              ...(this.currentContext.cid > 0 ? { cid: this.currentContext.cid } : {}),
              epId: this.currentContext.epId,
              page: this.currentContext.page,
              title: this.currentContext.title,
              partTitle: this.currentContext.partTitle,
              ownerName: this.currentContext.ownerName,
              duration: this.currentContext.duration,
              url: buildBiliVideoUrl(this.currentContext),
              mode: requestMode,
              modeGroup: requestModeGroup,
              ...(requestMode === 'custom' ? { customPromptPresetId: requestPreset } : {}),
              modelLabel: this.currentModelLabel,
              source: this.currentContext.source,
              markdown: this.streamBuffer,
              durationMs: msg.durationMs,
              usage: msg.usage,
              updatedAt: Date.now()
            };
            void upsertHistoryEntry(entry).then(() => this.refreshHistoryList());
          }
          if (requestMode === 'classroom') {
            this.trySetClassroomCourseNote(
              this.streamBuffer,
              {
                durationMs: msg.durationMs,
                usage: msg.usage,
                modelLabel: this.currentModelLabel || undefined
              },
              !isForeignTarget,
              false,
              Boolean(msg.truncated)
            );
            this.floatingChat.setSummaryStatus({ kind: 'ready' });
            this.syncButtonState();
            break;
          }
          this.drawer.setState({
            kind: 'done',
            markdown: this.streamBuffer,
            durationMs: msg.durationMs,
            usage: msg.usage,
            modelLabel: this.currentModelLabel || undefined,
            incomplete: isIncompleteDone(msg) && !msg.truncated
          });
          this.floatingChat.setSummaryStatus({ kind: 'ready' });
          if (msg.truncated) {
            this.drawer.showToast('内容未生成完整：已达到最大输出 Token 数');
          }
          this.syncButtonState();
          break;

        case 'ERROR':
          this.isGenerating = false;
          this.cleanupPort(port);
          if (msg.code === 'NO_CONFIG') {
            this.drawer.setState({ kind: 'no_config', message: msg.message });
            this.floatingChat.setSummaryStatus({ kind: 'no_config', message: msg.message });
          } else {
            this.drawer.setState({
              kind: 'error',
              message: msg.message,
              markdownSoFar: this.streamBuffer || undefined
            });
            this.floatingChat.setSummaryStatus({ kind: 'error', message: msg.message });
          }
          this.syncButtonState();
          break;
      }
    });

    const startMsg: ClientPortMessage = {
      type: 'START_SUMMARY',
      video,
      mode: requestMode,
      allowFallback: opts.allowFallback,
      useAsr: opts.useAsr,
      profileId: this.activeProfileId,
      customPromptPresetId: requestPreset
    };
    port.postMessage(startMsg);
  }

  private async handleSendChat(
    question: string,
    images?: string[],
    origin: 'drawer' | 'floating' = 'drawer'
  ): Promise<void> {
    if (!this.currentContext) return;
    this.abortChatStream();

    const showChatToast = (message: string) => {
      if (origin === 'floating') {
        this.floatingChat.showToast(message);
      } else {
        this.drawer.showToast(message);
      }
    };
    const restoreOriginDraft = (q: string, imgs?: string[]) => {
      if (origin === 'floating') {
        this.floatingChat.restoreDraft(q, imgs);
      } else {
        this.drawer.restoreChatDraft(q, imgs);
      }
    };

    const cleanImages = images && images.length > 0 ? images : undefined;
    const userTurn: ChatTurn = {
      role: 'user',
      content: question,
      createdAt: Date.now(),
      ...(cleanImages ? { images: cleanImages } : {})
    };
    const prevHistory = [...this.chatHistory];
    this.chatHistory = [...prevHistory, userTurn];
    this.chatStreamBuffer = '';
    this.syncChatState(this.chatHistory, '', '正在思考回答…');

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    } catch (err) {
      this.chatHistory = prevHistory;
      this.syncChatState(this.chatHistory, null);
      restoreOriginDraft(question, cleanImages);
      showChatToast(
        `连接后台失败：${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    this.chatPort = port;

    port.onDisconnect.addListener(() => {
      if (this.chatPort === port) {
        this.chatPort = null;
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.chatPort !== port) return;
      const msg = raw as ServerPortMessage;

      if (msg.type === 'STATUS') {
        if (!this.chatStreamBuffer) {
          this.syncChatState(this.chatHistory, '', msg.message);
        }
      } else if (msg.type === 'CHUNK') {
        this.chatStreamBuffer += msg.delta;
        this.syncChatState(this.chatHistory, this.chatStreamBuffer);
      } else if (msg.type === 'DONE') {
        const answer = this.chatStreamBuffer.trim()
          ? `${this.chatStreamBuffer.trim()}${msg.truncated ? TRUNCATED_OUTPUT_NOTICE : ''}`
          : '';
        this.chatPort = null;
        try {
          port.disconnect();
        } catch {
          // 忽略
        }
        if (answer) {
          this.chatHistory = [
            ...this.chatHistory,
            { role: 'assistant', content: answer, createdAt: Date.now() }
          ];
        }
        this.chatStreamBuffer = '';
        this.syncChatState(this.chatHistory, null);
      } else if (msg.type === 'ERROR') {
        this.chatPort = null;
        try {
          port.disconnect();
        } catch {
          // 忽略
        }
        const hadOutput = this.chatStreamBuffer.trim().length > 0;
        this.chatStreamBuffer = '';
        if (!hadOutput) {
          this.chatHistory = prevHistory;
          this.syncChatState(this.chatHistory, null);
          restoreOriginDraft(question, cleanImages);
        } else {
          this.syncChatState(this.chatHistory, null);
        }
        showChatToast(`追问失败：${msg.message}`);
      }
    });

    let chatSummaryContext = this.streamBuffer;
    if (this.currentMode === 'classroom') {
      const parsedNote = parseCourseNoteReply(this.streamBuffer, {
        bvid: this.currentContext.bvid,
        cid: this.currentContext.cid
      });
      if (parsedNote.ok) {
        chatSummaryContext = courseNoteToMarkdown(parsedNote.note);
      }
    }

    const chatMsg: ClientPortMessage = {
      type: 'START_CHAT',
      context: this.currentContext,
      summaryMarkdown: chatSummaryContext,
      history: prevHistory,
      question,
      ...(cleanImages ? { images: cleanImages } : {}),
      profileId: this.activeProfileId
    };
    port.postMessage(chatMsg);
  }

  /**
   * 每次只加载一次 IndexedDB；读取失败必须抛错而不是降级为空表，
   * 否则后续保存会把空列表写回、覆盖用户已存的截图。
   */
  private ensureScreenshotsLoaded(videoKey: string): Promise<ScreenshotNote[]> {
    if (!videoKey) return Promise.resolve([]);
    if (this.screenshotLoadedKeys.has(videoKey)) {
      return Promise.resolve(this.screenshotsByVideo.get(videoKey) ?? []);
    }
    const pending = this.screenshotLoadingPromises.get(videoKey);
    if (pending) return pending;

    let loadPromise: Promise<ScreenshotNote[]>;
    loadPromise = loadScreenshots(videoKey)
      .then((shots) => {
        this.screenshotsByVideo.set(videoKey, shots);
        this.screenshotLoadedKeys.add(videoKey);
        return shots;
      })
      .finally(() => {
        if (this.screenshotLoadingPromises.get(videoKey) === loadPromise) {
          this.screenshotLoadingPromises.delete(videoKey);
        }
      });
    this.screenshotLoadingPromises.set(videoKey, loadPromise);
    return loadPromise;
  }

  /** 切换抽屉展示的视频截图，并用版本号丢弃迟到的旧视频读取结果。 */
  private async activateScreenshotView(videoKey: string): Promise<void> {
    this.screenshotViewKey = videoKey;
    const version = ++this.screenshotViewVersion;
    if (!videoKey) {
      this.drawer.setScreenshots([]);
      return;
    }
    const known = this.screenshotLoadedKeys.has(videoKey)
      ? this.screenshotsByVideo.get(videoKey) ?? []
      : [];
    this.drawer.setScreenshots(known);
    try {
      const shots = await this.ensureScreenshotsLoaded(videoKey);
      if (version === this.screenshotViewVersion) {
        this.drawer.setScreenshots(shots);
      }
    } catch (err) {
      // 读取失败：不标记为已加载，后续保存会重新尝试读取并拒绝覆盖；明确告知用户
      console.warn('[bili-ai-summary] 读取本地截图失败:', err);
      if (version === this.screenshotViewVersion) {
        this.drawer.setScreenshots(known);
        const msg = err instanceof Error ? err.message : String(err);
        this.drawer.showToast(`读取本地截图失败：${msg}。为避免覆盖已有截图，本次未加载，保存已暂停。`);
      }
    }
  }

  /**
   * 同一视频的截图增删改按顺序落盘。每个操作直接读改写数据库最新记录，
   * 不再把本标签页的整组截图写回去覆盖其他标签页的增删或字段修改。
   */
  private enqueueScreenshotMutation(
    videoKey: string,
    operation: (videoKey: string) => Promise<SaveScreenshotsResult>
  ): Promise<void> {
    const previous = this.screenshotMutationQueues.get(videoKey) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        const saved = await operation(videoKey);
        this.screenshotsByVideo.set(videoKey, saved.shots);
        this.screenshotLoadedKeys.add(videoKey);
        if (saved.trimmed > 0) {
          console.info(`[Bili AI Summary] 截图数量超过本地上限，已清理 ${saved.trimmed} 张较早截图。`);
        }
        for (const evictedKey of saved.evictedVideoKeys) {
          this.screenshotsByVideo.delete(evictedKey);
          this.screenshotLoadedKeys.delete(evictedKey);
          if (this.screenshotViewKey === evictedKey) this.drawer.setScreenshots([]);
        }
        if (saved.evictedVideoKeys.length > 0) {
          this.drawer.showToast(
            `为保存当前截图，已清理其他 ${saved.evictedVideoKeys.length} 个视频的旧截图`
          );
        }
        if (this.screenshotViewKey === videoKey) {
          this.drawer.setScreenshots(saved.shots);
        }
      });
    this.screenshotMutationQueues.set(videoKey, run);
    return run;
  }

  private async handleCaptureScreenshot(): Promise<void> {
    if (!this.currentVideo) {
      this.drawer.showToast('当前不在视频播放页');
      return;
    }
    if (this.currentSpecialReportKind !== null || !this.isViewingCurrentPageVideo()) {
      this.drawer.showToast('请先返回当前播放视频的总结页再截取画面');
      return;
    }
    const activeCourseNote = this.drawer.getCourseNote();
    const capturedContext = this.currentContext;
    let frame: Awaited<ReturnType<typeof captureCurrentVideoFrame>>;
    try {
      frame = await captureCurrentVideoFrame(1280, 0.88);
    } catch (err) {
      this.drawer.showToast(err instanceof Error ? err.message : '截取视频画面失败');
      return;
    }
    // 学习模式（课程总结）下点击顶栏截图按钮：按当前秒数精准插入对应课程章节并即时可见，避免只进普通模式暂存列表
    if (activeCourseNote) {
      if (this.currentContext !== capturedContext || !this.drawer.getCourseNote()) {
        this.drawer.showToast('视频已切换，截图未插入');
        return;
      }
      await this.drawer.insertCourseNoteFrameByTimestamp({
        src: frame.dataUrl,
        seconds: frame.seconds,
        label: frame.label,
        alt: '手动截图'
      });
      return;
    }
    const videoKey = this.resolveCurrentVideoKey();
    if (!videoKey) {
      this.drawer.showToast('未能识别视频，截图未保存');
      return;
    }
    try {
      await this.enqueueScreenshotMutation(videoKey, (key) =>
        addScreenshot(key, {
          id: `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          seconds: frame.seconds,
          label: frame.label,
          dataUrl: frame.dataUrl,
          originalDataUrl: frame.dataUrl,
          caption: ''
        })
      );
      this.drawer.showToast(`已截取 ${frame.label} 画面并保存到笔记`);
    } catch (err) {
      this.drawer.showToast(
        `截图保存失败：${err instanceof Error ? err.message : '请检查浏览器存储空间或刷新页面后重试'}`
      );
    }
  }

  private async handleDeleteScreenshot(id: string): Promise<void> {
    const videoKey =
      this.screenshotViewKey ||
      this.getContextVideoKey(this.currentContext) ||
      (this.currentVideo ? getVideoKey(this.currentVideo) : '');
    if (!videoKey) return;
    try {
      await this.enqueueScreenshotMutation(videoKey, (key) => deleteScreenshot(key, id));
      this.drawer.showToast('已删除截图并同步保存');
    } catch (err) {
      this.drawer.showToast(`删除截图失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleConsumeScreenshots(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const videoKey =
      this.screenshotViewKey ||
      this.getContextVideoKey(this.currentContext) ||
      (this.currentVideo ? getVideoKey(this.currentVideo) : '');
    if (!videoKey) return;
    await this.enqueueScreenshotMutation(videoKey, async (key) => {
      let lastResult!: SaveScreenshotsResult;
      for (const id of ids) {
        lastResult = await deleteScreenshot(key, id);
      }
      return lastResult;
    });
  }

  private async handleUpdateScreenshotCaption(id: string, caption: string): Promise<void> {
    const videoKey = this.findScreenshotOwnerKey(id);
    if (!videoKey) return;
    try {
      await this.enqueueScreenshotMutation(videoKey, (key) =>
        updateScreenshot(key, id, { caption })
      );
      // 不整页重绘，避免输入框失焦；界面已由用户输入即时更新。
    } catch (err) {
      this.drawer.showToast(`批注保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleUpdateScreenshotImage(id: string, nextDataUrl: string): Promise<void> {
    const videoKey = this.findScreenshotOwnerKey(id);
    if (!videoKey) return;
    try {
      await this.enqueueScreenshotMutation(videoKey, async (key) => {
        const loaded = await this.ensureScreenshotsLoaded(key);
        const shot = loaded.find((item) => item.id === id);
        if (!shot) throw new Error('截图不存在或已被其他标签页删除。');
        return updateScreenshot(key, id, {
          originalDataUrl: shot.originalDataUrl || shot.dataUrl,
          dataUrl: nextDataUrl
        });
      });
      this.drawer.showToast('已保存编辑后的截图并更新笔记');
    } catch (err) {
      this.drawer.showToast(`保存编辑截图失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 防抖回调可能在切换视频后才触发，因此按截图 id 找原始归属，绝不写到当前页的新视频。 */
  private findScreenshotOwnerKey(shotId: string): string {
    for (const [key, shots] of this.screenshotsByVideo.entries()) {
      if (shots.some((shot) => shot.id === shotId)) return key;
    }
    return (
      this.screenshotViewKey ||
      this.getContextVideoKey(this.currentContext) ||
      this.resolveCurrentVideoKey()
    );
  }

  private abortHistoryQaStream(): void {
    if (this.historyQaPort) {
      try {
        this.historyQaPort.postMessage({ type: 'ABORT' } satisfies ClientPortMessage);
        this.historyQaPort.disconnect();
      } catch {
        // 忽略
      }
      this.historyQaPort = null;
    }
    this.historyQaStreamBuffer = '';
  }

  private async handleSendHistoryQa(question: string): Promise<void> {
    this.abortHistoryQaStream();
    const prevTurns = [...this.historyQaTurns];
    const userTurn: ChatTurn = {
      role: 'user',
      content: question,
      createdAt: Date.now()
    };
    this.historyQaTurns = [...prevTurns, userTurn];
    this.historyQaStreamBuffer = '';
    this.drawer.setHistoryQaState(this.historyQaTurns, '', '正在本地检索相关历史总结与知识库…');

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    } catch (err) {
      this.drawer.setHistoryQaState(this.historyQaTurns, null);
      this.drawer.showToast(
        `后台连接失败：${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    this.historyQaPort = port;
    port.onDisconnect.addListener(() => {
      if (this.historyQaPort === port) {
        this.historyQaPort = null;
        if (this.historyQaStreamBuffer) {
          this.historyQaTurns = [
            ...this.historyQaTurns,
            { role: 'assistant', content: this.historyQaStreamBuffer, createdAt: Date.now() }
          ];
          this.historyQaStreamBuffer = '';
        }
        this.drawer.setHistoryQaState(this.historyQaTurns, null);
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.historyQaPort !== port) return;
      const msg = raw as ServerPortMessage;

      if (msg.type === 'HISTORY_QA_SOURCES') {
        this.drawer.setHistoryQaState(
          this.historyQaTurns,
          this.historyQaStreamBuffer,
          '正在结合命中历史笔记生成回答…',
          msg.sources
        );
      } else if (msg.type === 'STATUS') {
        if (!this.historyQaStreamBuffer) {
          this.drawer.setHistoryQaState(this.historyQaTurns, '', msg.message);
        }
      } else if (msg.type === 'CHUNK') {
        this.historyQaStreamBuffer += msg.delta;
        this.drawer.setHistoryQaState(this.historyQaTurns, this.historyQaStreamBuffer);
      } else if (msg.type === 'DONE') {
        const answer = this.historyQaStreamBuffer.trim()
          ? `${this.historyQaStreamBuffer.trim()}${msg.truncated ? TRUNCATED_OUTPUT_NOTICE : ''}`
          : '';
        this.historyQaPort = null;
        try {
          port.disconnect();
        } catch {
          // 忽略
        }
        if (answer) {
          this.historyQaTurns = [
            ...this.historyQaTurns,
            { role: 'assistant', content: answer, createdAt: Date.now() }
          ];
        }
        this.historyQaStreamBuffer = '';
        this.drawer.setHistoryQaState(this.historyQaTurns, null);
      } else if (msg.type === 'ERROR') {
        this.historyQaPort = null;
        try {
          port.disconnect();
        } catch {
          // 忽略
        }
        this.historyQaStreamBuffer = '';
        this.drawer.setHistoryQaState(this.historyQaTurns, null);
        this.drawer.showToast(`历史问答失败：${msg.message}`);
      }
    });

    port.postMessage({
      type: 'START_HISTORY_QA',
      question,
      history: prevTurns,
      profileId: this.activeProfileId
    } satisfies ClientPortMessage);
  }

  private async handleSaveEditedMarkdown(markdown: string): Promise<boolean> {
    if (this.currentSpecialReportKind !== null) {
      const reportKind = this.currentSpecialReportKind;
      if (this.currentSpecialReportKind === reportKind) {
        this.streamBuffer = markdown;
        this.drawer.showToast('修改已保存（导图与导出已同步）');
        return true;
      }
      return true;
    }

    if (!this.currentContext) {
      if (!this.currentContext && this.currentSpecialReportKind === null) {
        this.streamBuffer = markdown;
        this.drawer.showToast('修改已保存');
        return true;
      }
      return true;
    }

    // 保存期间用户可能切换视频/模式/专题：全部以发起保存时的会话快照为准，
    // 持久化与缓存写回原视频，但绝不改写当前新会话的 streamBuffer、进度标记或提示。
    const sessionContext = this.currentContext;
    const sessionMode = this.currentMode;
    const sessionModeGroup = this.currentModeGroup;
    const sessionPreset = this.activeCustomPromptPresetId;
    const sessionVariant = this.getModeVariantKey(sessionMode, sessionPreset, sessionModeGroup);
    const sessionProfileId = this.activeProfileId;
    const wasViewingCurrent = this.isViewingCurrentPageVideo();
    const videoKey = this.getContextVideoKey(sessionContext);
    const cacheKey = `${videoKey}::${sessionVariant}::${sessionProfileId}`;
    const existingCache = this.cache.get(cacheKey);
    const durationMs = existingCache?.durationMs ?? this.currentSummaryDurationMs;
    const usage = existingCache?.usage ?? this.currentSummaryUsage;

    const nextCache: CachedSummary = {
      context: sessionContext,
      markdown,
      durationMs,
      usage,
      fromHistory: existingCache?.fromHistory,
      modelLabel: existingCache?.modelLabel ?? (this.currentModelLabel || undefined)
    };

    const entry: SummaryHistoryEntry = {
      key: `${videoKey}::${sessionVariant}`,
      videoKey,
      bvid: sessionContext.bvid,
      ...(sessionContext.cid > 0 ? { cid: sessionContext.cid } : {}),
      epId: sessionContext.epId,
      page: sessionContext.page,
      title: sessionContext.title,
      partTitle: sessionContext.partTitle,
      ownerName: sessionContext.ownerName,
      duration: sessionContext.duration,
      url: buildBiliVideoUrl(sessionContext),
      mode: sessionMode,
      modeGroup: sessionModeGroup,
      ...(sessionMode === 'custom' ? { customPromptPresetId: sessionPreset } : {}),
      modelLabel: this.currentModelLabel || '手动编辑',
      source: sessionContext.source,
      markdown,
      durationMs,
      usage,
      updatedAt: Date.now()
    };
    try {
      await upsertHistoryEntry(entry);
    } catch (err) {
      this.drawer.showToast(
        `保存失败：${err instanceof Error ? err.message : String(err)}。编辑稿仍保留，可重试或复制备份。`
      );
      return false;
    }
    const sameSession =
      this.currentSpecialReportKind === null &&
      this.currentContext === sessionContext &&
      this.currentMode === sessionMode &&
      this.activeCustomPromptPresetId === sessionPreset &&
      this.activeProfileId === sessionProfileId;
    this.cache.set(cacheKey, nextCache);
    if (sameSession) {
      this.streamBuffer = markdown;
      if (wasViewingCurrent) {
        try {
          this.applyProgressMarkers(markdown, sessionContext.duration);
        } catch (err) {
          console.warn('[bili-ai-summary] 编辑已落盘，但刷新进度标记失败:', err);
        }
      }
    }
    try {
      await this.refreshHistoryList();
    } catch (err) {
      // 磁盘写入已经成功，不能因为附件刷新失败而谎报“保存失败”，否则用户重试可能覆盖编辑稿。
      console.warn('[bili-ai-summary] 编辑已落盘，但刷新历史列表失败:', err);
    }
    this.drawer.showToast(
      sameSession
        ? '修改已保存（导图、历史与导出已同步）'
        : `已保存「${sessionContext.title}」的修改（当前已切换到其他内容）`
    );
    return true;
  }

  /**
   * 持久化保存课程总结的本地改动（章节增删改/重命名、本地收藏状态、真实视频截帧、复习卡标记），
   * 并同步刷新内存缓存、历史记录与播放器进度条课程节点。
   */
  private async handleSaveCourseNote(note: CourseNote): Promise<boolean> {
    if (!this.currentContext || this.currentSpecialReportKind !== null) {
      return true;
    }

    const sessionContext = this.currentContext;
    const sessionMode = this.currentMode;
    const sessionModeGroup = this.currentModeGroup;
    const sessionPreset = this.activeCustomPromptPresetId;
    const sessionVariant = this.getModeVariantKey(sessionMode, sessionPreset, sessionModeGroup);
    const sessionProfileId = this.activeProfileId;
    const wasViewingCurrent = this.isViewingCurrentPageVideo();
    const videoKey = this.getContextVideoKey(sessionContext);
    const cacheKey = `${videoKey}::${sessionVariant}::${sessionProfileId}`;
    const existingCache = this.cache.get(cacheKey);
    const durationMs = existingCache?.durationMs ?? this.currentSummaryDurationMs;
    const usage = existingCache?.usage ?? this.currentSummaryUsage;
    const serialized = JSON.stringify(note);

    const entry: SummaryHistoryEntry = {
      key: `${videoKey}::${sessionVariant}`,
      videoKey,
      bvid: sessionContext.bvid,
      ...(sessionContext.cid > 0 ? { cid: sessionContext.cid } : {}),
      epId: sessionContext.epId,
      page: sessionContext.page,
      title: sessionContext.title,
      partTitle: sessionContext.partTitle,
      ownerName: sessionContext.ownerName,
      duration: sessionContext.duration,
      url: buildBiliVideoUrl(sessionContext),
      mode: sessionMode,
      modeGroup: sessionModeGroup,
      ...(sessionMode === 'custom' ? { customPromptPresetId: sessionPreset } : {}),
      modelLabel: existingCache?.modelLabel ?? (this.currentModelLabel || '课程总结'),
      source: sessionContext.source,
      markdown: serialized,
      durationMs,
      usage,
      updatedAt: Date.now()
    };

    try {
      await upsertHistoryEntry(entry);
    } catch (err) {
      this.drawer.showToast(
        `课程总结保存失败：${err instanceof Error ? err.message : String(err)}。请稍后重试或先清理旧历史。`
      );
      return false;
    }

    const nextCache: CachedSummary = {
      context: sessionContext,
      markdown: serialized,
      durationMs,
      usage,
      fromHistory: existingCache?.fromHistory,
      modelLabel: existingCache?.modelLabel ?? (this.currentModelLabel || undefined)
    };
    this.cache.set(cacheKey, nextCache);

    const sameSession =
      this.currentSpecialReportKind === null &&
      this.currentContext === sessionContext &&
      this.currentMode === sessionMode &&
      this.activeCustomPromptPresetId === sessionPreset &&
      this.activeProfileId === sessionProfileId;
    if (sameSession) {
      this.streamBuffer = serialized;
      if (wasViewingCurrent) {
        try {
          this.progressMarkers.renderCourseNotePoints(note.sections, sessionContext.duration);
        } catch (err) {
          console.warn('[bili-ai-summary] 课程总结已落盘，但刷新进度条章节点失败:', err);
        }
      }
    }
    try {
      await this.refreshHistoryList();
    } catch (err) {
      console.warn('[bili-ai-summary] 课程总结已落盘，但刷新历史列表失败:', err);
    }
    return true;
  }

  /**
   * 为课程总结的 video_frame 块截取当前播放视频的真实画面（可选先跳至指定秒数再截帧）。
   */
  private async handleCaptureCourseFrame(opts: {
    seekSeconds?: number;
    restoreOriginal?: boolean;
  }): Promise<{ src: string; seconds: number; label: string } | null> {
    if (!this.currentVideo) {
      this.drawer.showToast('当前不在视频播放页，无法截帧');
      return null;
    }
    if (this.currentSpecialReportKind !== null || !this.isViewingCurrentPageVideo()) {
      this.drawer.showToast('请先返回当前播放视频的课程总结再截取画面');
      return null;
    }
    try {
      const frame =
        typeof opts.seekSeconds === 'number' && Number.isFinite(opts.seekSeconds)
          ? await seekAndCaptureVideoFrame(opts.seekSeconds, {
              restoreOriginal: opts.restoreOriginal === true,
              maxWidth: 1280,
              quality: 0.88
            })
          : await captureCurrentVideoFrame(1280, 0.88);
      return {
        src: frame.dataUrl,
        seconds: frame.seconds,
        label: frame.label
      };
    } catch (err) {
      this.drawer.showToast(err instanceof Error ? err.message : '截取视频画面失败');
      return null;
    }
  }

  private async handleTranslateSubtitles(): Promise<void> {
    if (!this.currentContext || this.currentContext.subtitles.length === 0) return;

    this.drawer.setTranslatingSubtitles(true);
    try {
      // 上限保护：最多翻译前 200 条避免单次请求耗时过长
      const targets = this.currentContext.subtitles.slice(0, 200).map((seg, index) => ({
        index,
        content: seg.content
      }));

      const res = (await chrome.runtime.sendMessage({
        type: 'TRANSLATE_SUBTITLES',
        subtitles: targets,
        profileId: this.activeProfileId
      })) as TranslateSubtitlesResult;

      if (!res?.ok || !res.translations) {
        this.drawer.setTranslatingSubtitles(false);
        this.drawer.showToast(res?.error || '字幕翻译失败');
        return;
      }

      this.drawer.setSubtitlesTranslated(res.translations);
      this.drawer.showToast(`已完成 ${Object.keys(res.translations).length} 条字幕双语翻译`);
    } catch (err) {
      this.drawer.setTranslatingSubtitles(false);
      this.drawer.showToast(err instanceof Error ? err.message : '字幕翻译异常');
    }
  }

  private async refreshHistoryList(): Promise<void> {
    const entries = await loadHistory();
    let donePages: number[] = [];
    if (this.currentContext?.epId && this.currentContext.pages && this.currentContext.pages.length > 0) {
      const epIdToPage = new Map<number, number>();
      for (const p of this.currentContext.pages) {
        if (p.epId) epIdToPage.set(p.epId, p.page);
      }
      donePages = entries
        .filter((e) => typeof e.epId === 'number' && epIdToPage.has(e.epId))
        .map((e) => epIdToPage.get(e.epId!)!);
    } else {
      const bvid = this.currentContext?.bvid || this.currentVideo?.bvid;
      donePages = bvid ? entries.filter((e) => e.bvid === bvid).map((e) => e.page) : [];
    }
    this.drawer.setHistoryEntries(entries, donePages);
  }

  private async handleDeleteHistory(key: string): Promise<void> {
    await deleteHistoryEntry(key);
    await this.refreshHistoryList();
    this.drawer.showToast('已删除该条历史记录');
  }

  private async handleClearHistory(): Promise<void> {
    await clearHistory();
    this.cache.clear();
    await this.refreshHistoryList();
    this.drawer.showToast('已清空全部历史记录');
  }

  private openHistoryEntryInDrawer(entry: SummaryHistoryEntry): void {
    const restoredContext: VideoContext = {
      bvid: entry.bvid,
      aid: 0,
      cid: entry.cid ?? 0,
      epId: entry.epId,
      title: entry.title,
      ownerName: entry.ownerName,
      duration: entry.duration,
      partTitle: entry.partTitle,
      page: entry.page,
      totalPages: 1,
      desc: '',
      tname: '',
      source: entry.source,
      subtitleCount: 0,
      subtitles: [],
      comments: [],
      truncated: false,
      isLoggedIn: true,
      formattedContent: ''
    };
    this.currentSpecialReportKind = null;
    this.currentContext = restoredContext;
    this.streamBuffer = entry.markdown;
    this.currentMode = entry.mode;
    this.currentModeGroup = entry.modeGroup ?? (entry.mode === 'classroom' ? 'study' : 'browse');
    if (entry.mode === 'custom') {
      this.activeCustomPromptPresetId = normalizeCustomPromptPresetId(entry.customPromptPresetId);
      this.drawer.setCustomPromptPresetId(this.activeCustomPromptPresetId);
    }
    this.currentModelLabel = entry.modelLabel;
    this.currentSummaryDurationMs = entry.durationMs;
    this.currentSummaryUsage = entry.usage;
    this.chatHistory = [];

    const entryVideoKey = entry.videoKey || this.getContextVideoKey(restoredContext);
    const isForeign = !this.isViewingCurrentPageVideo();
    this.drawer.setMode(entry.mode, this.currentModeGroup);
    void this.activateScreenshotView(entryVideoKey);
    this.drawer.setContext(restoredContext);
    this.drawer.setForeignHistory(isForeign);
    this.syncChatState([], null);
    this.floatingChat.setSummaryStatus({ kind: 'ready' });
    if (entry.mode === 'classroom' && this.trySetClassroomCourseNote(entry.markdown, {
      durationMs: entry.durationMs,
      usage: entry.usage,
      fromHistory: true,
      modelLabel: entry.modelLabel
    }, !isForeign, true)) {
      this.drawer.switchTab('summary');
      return;
    }
    this.drawer.setState({
      kind: 'done',
      markdown: entry.markdown,
      durationMs: entry.durationMs,
      usage: entry.usage,
      fromHistory: true,
      modelLabel: entry.modelLabel
    });
    if (!isForeign) {
      this.applyProgressMarkers(entry.markdown, entry.duration);
    } else {
      this.progressMarkers.clearChapters();
    }
    this.drawer.switchTab('summary');
  }

  private navigateToPart(page: number): void {
    if (this.currentContext?.epId && this.currentContext.pages) {
      const target = this.currentContext.pages.find((p) => p.page === page);
      if (target?.epId) {
        window.location.href = `https://www.bilibili.com/bangumi/play/ep${target.epId}`;
        return;
      }
    }
    const url = new URL(window.location.href);
    url.searchParams.set('p', String(page));
    window.location.href = url.toString();
  }

  private async handleGenerateSeriesSummary(): Promise<void> {
    if (!this.currentContext) return;
    const allHistory = await loadHistory();

    // 每个分 P / 番剧分集取最新一条历史总结
    const byPage = new Map<number, { page: number; partTitle: string; markdown: string }>();
    if (this.currentContext.epId && this.currentContext.pages && this.currentContext.pages.length > 0) {
      const epMetaMap = new Map(
        this.currentContext.pages
          .filter((p) => typeof p.epId === 'number')
          .map((p) => [p.epId!, p])
      );
      for (const item of allHistory) {
        if (typeof item.epId === 'number' && epMetaMap.has(item.epId)) {
          const epPage = epMetaMap.get(item.epId)!;
          if (!byPage.has(epPage.page)) {
            byPage.set(epPage.page, {
              page: epPage.page,
              partTitle: epPage.part || item.partTitle || `第 ${epPage.page} 集`,
              markdown: extractReadableHistoryMarkdown(item.markdown, item.mode)
            });
          }
        }
      }
    } else if (this.currentContext.bvid) {
      const bvid = this.currentContext.bvid;
      for (const item of allHistory) {
        if (item.bvid === bvid && !byPage.has(item.page)) {
          byPage.set(item.page, {
            page: item.page,
            partTitle: item.partTitle || `第 ${item.page} P`,
            markdown: extractReadableHistoryMarkdown(item.markdown, item.mode)
          });
        }
      }
    }

    const entries = [...byPage.values()].sort((a, b) => a.page - b.page);

    if (entries.length < 2) {
      this.drawer.showToast('至少先总结 2 个分 P / 分集才能汇总生成系列总纲');
      return;
    }

    this.abortActiveStream(true);
    this.abortChatStream();
    this.chatHistory = [];
    this.currentSpecialReportKind = 'series';
    this.syncChatState([], null);
    this.floatingChat.setSummaryStatus({ kind: 'idle' });
    this.drawer.setSpecialReport({
      kind: 'series',
      title: `《${this.currentContext.title}》系列课程总纲`,
      badge: `系列课程总纲（${entries.length} 集）`,
      subtitle: `UP 主：${this.currentContext.ownerName}`
    });
    this.isGenerating = true;
    this.streamBuffer = '';
    this.drawer.switchTab('summary');
    this.drawer.setState({
      kind: 'loading',
      message: `正在整合已总结的 ${entries.length} 个分集生成系列总纲…`
    });
    this.syncButtonState();

    const port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    this.port = port;

    port.onDisconnect.addListener(() => {
      if (this.port === port) {
        this.port = null;
        if (this.isGenerating) {
          this.isGenerating = false;
          this.drawer.setState({
            kind: 'error',
            message: '后台连接意外中断，请重试。',
            markdownSoFar: this.streamBuffer || undefined
          });
          this.syncButtonState();
        }
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.port !== port) return;
      const msg = raw as ServerPortMessage;
      if (msg.type === 'STATUS') {
        if (!this.streamBuffer) {
          this.drawer.setState({ kind: 'loading', message: msg.message });
        }
      } else if (msg.type === 'CHUNK') {
        this.streamBuffer += msg.delta;
        this.drawer.setState({ kind: 'streaming', markdown: this.streamBuffer });
      } else if (msg.type === 'DONE') {
        this.isGenerating = false;
        this.cleanupPort(port);
        this.drawer.setState({
          kind: 'done',
          markdown: this.streamBuffer,
          durationMs: msg.durationMs,
          usage: msg.usage,
          incomplete: isIncompleteDone(msg) && !msg.truncated
        });
        if (msg.truncated) {
          this.drawer.showToast('内容未生成完整：已达到最大输出 Token 数');
        }
        this.syncButtonState();
      } else if (msg.type === 'ERROR') {
        this.isGenerating = false;
        this.cleanupPort(port);
        this.drawer.setState({ kind: 'error', message: msg.message });
        this.syncButtonState();
      }
    });

    port.postMessage({
      type: 'START_SERIES_SUMMARY',
      videoTitle: this.currentContext.title,
      ownerName: this.currentContext.ownerName,
      entries,
      profileId: this.activeProfileId
    } satisfies ClientPortMessage);
  }

  private cleanupPort(port: chrome.runtime.Port): void {
    if (this.port === port) {
      this.port = null;
    }
    try {
      port.disconnect();
    } catch {
      // 忽略
    }
  }

  private async refreshBookmarksList(): Promise<void> {
    const items = await loadBookmarks();
    this.drawer.setBookmarks(items);
  }

  private async handleAddBookmark(payload: {
    text: string;
    seconds?: number;
    timeLabel?: string;
  }): Promise<void> {
    if (!this.currentContext) return;
    const videoKey = this.getContextVideoKey(this.currentContext);
    const existingList = await loadBookmarks();
    const matched = existingList.find(
      (item) =>
        (item.videoKey
          ? item.videoKey === videoKey
          : item.bvid === this.currentContext!.bvid && item.page === this.currentContext!.page) &&
        item.text === payload.text
    );
    if (matched) {
      const next = await deleteBookmarkItem(matched.id);
      this.drawer.setBookmarks(next);
      this.drawer.showToast('已取消收藏');
      return;
    }
    const next = await addBookmarkItem({
      id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      videoKey,
      bvid: this.currentContext.bvid,
      epId: this.currentContext.epId,
      page: this.currentContext.page,
      title: this.currentContext.title,
      ownerName: this.currentContext.ownerName,
      url: buildBiliVideoUrl(this.currentContext),
      seconds: payload.seconds,
      timeLabel: payload.timeLabel,
      text: payload.text,
      note: '',
      createdAt: Date.now()
    });
    this.drawer.setBookmarks(next);
    this.drawer.showToast('已收藏到跨视频知识库');
  }

  private async handleUpdateBookmarkNote(id: string, note: string): Promise<void> {
    const next = await updateBookmarkNote(id, note);
    this.drawer.setBookmarks(next);
  }

  private async handleDeleteBookmark(id: string): Promise<void> {
    const next = await deleteBookmarkItem(id);
    this.drawer.setBookmarks(next);
    this.drawer.showToast('已移除收藏');
  }

  private async handleClearBookmarks(): Promise<void> {
    await clearBookmarks();
    this.drawer.setBookmarks([]);
    this.drawer.showToast('已清空知识库收藏');
  }

  private async handleCompareHistoryEntries(entries: SummaryHistoryEntry[]): Promise<void> {
    if (entries.length < 2) return;
    this.abortActiveStream(true);
    this.abortChatStream();
    this.chatHistory = [];
    this.currentSpecialReportKind = 'compare';
    this.syncChatState([], null);
    this.floatingChat.setSummaryStatus({ kind: 'idle' });
    this.drawer.setSpecialReport({
      kind: 'compare',
      title: `多视频横向对比（${entries.map((e) => e.title.slice(0, 14)).join(' vs ')}）`,
      badge: `多视频横向对比（${entries.length} 个视频）`,
      subtitle: entries
        .map((e) => e.ownerName)
        .filter(Boolean)
        .slice(0, 4)
        .join(' / ')
    });
    this.isGenerating = true;
    this.streamBuffer = '';
    this.drawer.switchTab('summary');
    this.drawer.setState({
      kind: 'loading',
      message: `正在横向对比 ${entries.length} 个视频并生成对比报告…`
    });
    this.syncButtonState();

    const port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    this.port = port;

    port.onDisconnect.addListener(() => {
      if (this.port === port) {
        this.port = null;
        if (this.isGenerating) {
          this.isGenerating = false;
          this.drawer.setState({
            kind: 'error',
            message: '后台连接意外中断，请重试。',
            markdownSoFar: this.streamBuffer || undefined
          });
          this.syncButtonState();
        }
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.port !== port) return;
      const msg = raw as ServerPortMessage;
      if (msg.type === 'STATUS') {
        if (!this.streamBuffer) {
          this.drawer.setState({ kind: 'loading', message: msg.message });
        }
      } else if (msg.type === 'CHUNK') {
        this.streamBuffer += msg.delta;
        this.drawer.setState({ kind: 'streaming', markdown: this.streamBuffer });
      } else if (msg.type === 'DONE') {
        this.isGenerating = false;
        this.cleanupPort(port);
        this.drawer.setState({
          kind: 'done',
          markdown: this.streamBuffer,
          durationMs: msg.durationMs,
          usage: msg.usage,
          incomplete: isIncompleteDone(msg) && !msg.truncated
        });
        if (msg.truncated) {
          this.drawer.showToast('内容未生成完整：已达到最大输出 Token 数');
        }
        this.syncButtonState();
      } else if (msg.type === 'ERROR') {
        this.isGenerating = false;
        this.cleanupPort(port);
        this.drawer.setState({ kind: 'error', message: msg.message });
        this.syncButtonState();
      }
    });

    port.postMessage({
      type: 'START_COMPARE_SUMMARY',
      entries: entries.map((item) => ({
        title: item.title,
        ownerName: item.ownerName,
        duration: item.duration,
        url: item.url,
        markdown: extractReadableHistoryMarkdown(item.markdown, item.mode)
      })),
      profileId: this.activeProfileId
    } satisfies ClientPortMessage);
  }
}

const controller = new BiliAiSummaryController();
void controller.init();
