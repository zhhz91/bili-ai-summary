export type ProviderPresetId =
  | 'siliconflow'
  | 'zhipu'
  | 'modelscope'
  | 'deepseek'
  | 'qwen'
  | 'moonshot'
  | 'gemini'
  | 'openai'
  | 'ollama'
  | 'custom';

export interface ProviderPreset {
  id: ProviderPresetId;
  label: string;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  suggestedModelHints?: Record<string, string>;
  requiresApiKey: boolean;
  docHint: string;
  freeTag?: string;
  applyUrl?: string;
}

export interface ModelProfile {
  id: string;
  name: string;
  providerId: ProviderPresetId;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
}

export type AsrPresetId = 'siliconflow' | 'local' | 'openai' | 'custom';

export interface AsrPreset {
  id: AsrPresetId;
  label: string;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  docHint: string;
  freeTag?: string;
  applyUrl?: string;
}

export interface AsrRecommendation {
  id: string;
  presetId: AsrPresetId;
  title: string;
  vendor: string;
  model: string;
  badge: string;
  costTag: string;
  networkTag: string;
  timestampMode: string;
  pros: string[];
  cons: string[];
  bestFor: string;
}

export type WhisperMirrorMode = 'mirror' | 'official';

export interface WhisperModelSpec {
  id: 'tiny' | 'base' | 'small' | 'medium' | 'large-v3-turbo';
  name: string;
  repoId: string;
  webgpuDtype: 'fp16' | 'q4';
  wasmDtype: 'q8' | 'q4';
  aliases: string[];
  params: string;
  diskSize: string;
  vramNeed: string;
  speedRating: string;
  accuracyRating: string;
  badge?: string;
  pros: string[];
  cons: string[];
  bestFor: string;
}

export interface LocalWhisperModelState {
  specId: WhisperModelSpec['id'];
  installed: boolean;
  cachedBytes?: number;
  cachedDtypeHint?: string;
  cachedHost?: string;
  downloading?: boolean;
  progress?: number;
  loadedBytes?: number;
  totalBytes?: number;
  currentFile?: string;
  error?: string;
}

export interface LocalWhisperInspectResult {
  ok: boolean;
  webgpuAvailable: boolean;
  shaderF16Available: boolean;
  deviceLabel: string;
  storageUsedBytes?: number;
  storageQuotaBytes?: number;
  models: LocalWhisperModelState[];
  latencyMs: number;
  error?: string;
}

export interface LocalWhisperDownloadProgress {
  specId: WhisperModelSpec['id'];
  progress: number;
  loadedBytes: number;
  totalBytes: number;
  currentFile?: string;
  status: 'downloading' | 'ready' | 'error';
  message?: string;
}

export interface AsrConfig {
  enabled: boolean;
  presetId: AsrPresetId;
  baseUrl: string;
  apiKey: string;
  model: string;
  language: string;
  enableVadTimestamps: boolean;
  whisperMirror?: WhisperMirrorMode;
}

export type SummaryMode = 'standard' | 'brief' | 'detailed' | 'classroom' | 'custom';
/** 总结的两大使用场景：日常刷视频 / 学习。各组的可选具体模式与默认值见 presets.ts。 */
export type SummaryModeGroup = 'browse' | 'study';
/** 输出预算耗尽后的处理方式：真实上限永远由用户在模型配置里决定，本项只决定是否续写。 */
export type ContinuationMode = 'off' | 'auto';
/** 用户自定义模板 ID（支持任意安全字符串 ID，并兼容历史 mine/study/action/opinion 记录）。 */
export type CustomPromptPresetId = string;
export type ThemePreference = 'auto' | 'light' | 'dark';

export interface CustomPromptTemplate {
  id: string;
  label: string;
  shortDesc: string;
  prompt: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExtensionSettings {
  activeProfileId: string;
  profiles: ModelProfile[];
  defaultMode: SummaryMode;
  /** 与 defaultMode 配对的场景大类；旧配置缺少此项时按 defaultMode 推断。 */
  defaultModeGroup: SummaryModeGroup;
  /** 旧版单份自定义提示词（仅用于向后兼容迁移与老备份读取）。 */
  customPrompt: string;
  /** 用户自行创建的自定义模板列表；初始为空，不内置强加预设。 */
  customTemplates: CustomPromptTemplate[];
  /** 「自定义」模式下当前选中的模板 ID；空字符串表示尚未创建/选择模板。 */
  customPromptPresetId: CustomPromptPresetId;
  autoFallbackWithoutSubtitle: boolean;
  maxContentChars: number;
  theme: ThemePreference;
  drawerWidth: number;
  enableProgressMarkers: boolean;
  detectSponsorSegments: boolean;
  enableSponsorSkipPrompt: boolean;
  enableCommentCrossCheck: boolean;
  enableBrowsePreview: boolean;
  /** 独立提问悬浮窗（支持全屏置顶提问、空闲半透明）；开启后隐藏抽屉底部固定输入框。 */
  enableFloatingChat: boolean;
  /** 提问悬浮窗平时未点击时的不透明度（0.10 ~ 1.00，数值越低越透明）。 */
  floatingChatIdleOpacity: number;
  /** 展开提问悬浮窗时若视频正在播放则自动暂停，发送或收起后自动恢复播放。 */
  floatingChatAutoPause: boolean;
  /** 课堂 / 教程类总结时，额外抽取关键帧做本机 OCR，并与字幕、评论交叉标注。 */
  enableVisualEvidence: boolean;
  /** 截断后如何处理；off 保留截断提示，auto 自动分段续写（绝不再请求更多 token）。 */
  continuationMode: ContinuationMode;
  /** 首次完整总结后的最多自动续写次数。 */
  maxContinuations: number;
  /** 是否已完成首次配置；旧版已配置用户迁移时视为 true。 */
  onboardingCompleted: boolean;
  asr: AsrConfig;
}

export interface VideoIdentifier {
  bvid?: string;
  aid?: number;
  epId?: number;
  seasonId?: number;
  page: number;
}

export interface VideoPageItem {
  page: number;
  cid: number;
  part: string;
  duration: number;
  epId?: number;
  bvid?: string;
}

export interface VideoBriefMeta {
  bvid: string;
  aid: number;
  cid: number;
  epId?: number;
  title: string;
  ownerName: string;
  duration: number;
  partTitle: string;
  page: number;
  totalPages: number;
  pages?: VideoPageItem[];
  desc: string;
  tname: string;
}

export interface SubtitleSegment {
  from: number;
  to: number;
  content: string;
  translated?: string;
}

export interface TopComment {
  author: string;
  likes: number;
  content: string;
  isTop?: boolean;
}

export interface DanmakuBucket {
  startSec: number;
  endSec: number;
  count: number;
  topSamples: string[];
}

export interface DanmakuPeak {
  startSec: number;
  endSec: number;
  count: number;
  samples: string[];
}

export interface DanmakuAnalysis {
  totalCount: number;
  bucketDurationSec: number;
  buckets: DanmakuBucket[];
  peaks: DanmakuPeak[];
  topPhrases: Array<{ text: string; count: number }>;
}

export interface SavedHighlightItem {
  id: string;
  videoKey: string;
  bvid: string;
  epId?: number;
  page: number;
  title: string;
  ownerName: string;
  url: string;
  seconds?: number;
  timeLabel?: string;
  text: string;
  note: string;
  createdAt: number;
}

export type VideoContextSource = 'subtitle' | 'asr' | 'fallback';

export interface VisualEvidenceItem {
  seconds: number;
  text: string;
  confidence?: number;
  /** 与字幕、评论的字面交叉标注，不是事实真值判断。 */
  support: 'subtitle' | 'comment' | 'both' | 'unverified';
  matchedSubtitleTerms: string[];
  matchedCommentTerms: string[];
}

export interface VideoContext extends VideoBriefMeta {
  source: VideoContextSource;
  hasTimestamps?: boolean;
  subtitleLang?: string;
  subtitleLangDoc?: string;
  subtitleCount: number;
  subtitles: SubtitleSegment[];
  comments: TopComment[];
  danmaku?: DanmakuAnalysis;
  truncated: boolean;
  isLoggedIn: boolean;
  formattedContent: string;
  /** 关键帧本地 OCR 的原始识别与交叉标注；仅在用户开启对应选项时采集。 */
  visualEvidence?: VisualEvidenceItem[];
  visualEvidenceNote?: string;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  /** 可选附带图片（仅 data:image/ 位图 Data URL，供多模态追问使用）。 */
  images?: string[];
}

export interface ScreenshotNote {
  id: string;
  seconds: number;
  label: string;
  dataUrl: string;
  originalDataUrl?: string;
  caption?: string;
}

export interface AbLoopState {
  startSec: number | null;
  endSec: number | null;
  enabled: boolean;
  loopCount: number;
}

export interface ChapterMarker {
  seconds: number;
  endSeconds?: number;
  label: string;
  isSponsor?: boolean;
}

export interface SummaryHistoryEntry {
  key: string;
  videoKey: string;
  bvid: string;
  cid?: number;
  epId?: number;
  page: number;
  title: string;
  partTitle: string;
  ownerName: string;
  duration: number;
  url: string;
  mode: SummaryMode;
  /** 产生该摘要是所选的大类；旧历史缺省时按模式推断（课堂→学习，其余→日常）。 */
  modeGroup?: SummaryModeGroup;
  /** 仅 custom 模式有值；旧历史缺省视为 mine。 */
  customPromptPresetId?: CustomPromptPresetId;
  modelLabel: string;
  source: VideoContextSource;
  markdown: string;
  durationMs: number;
  usage?: TokenUsage;
  updatedAt: number;
}

export interface UsageStats {
  totalSummaries: number;
  totalChats: number;
  totalTranslations: number;
  totalAsrRuns: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  lastUpdatedAt: number;
}

export interface VadAudioSlice {
  startSec: number;
  endSec: number;
  wavBase64: string;
}

// Content Script -> Background Port 消息
export type ClientPortMessage =
  | {
      type: 'START_SUMMARY';
      video: VideoIdentifier;
      mode: SummaryMode;
      allowFallback: boolean;
      useAsr?: boolean;
      profileId?: string;
      /** 与本次请求绑定的自定义模板，避免刚点选模板时后台尚未读到异步持久化的设置。 */
      customPromptPresetId?: CustomPromptPresetId;
    }
  | {
      type: 'VAD_SLICES_READY';
      requestId: string;
      slices: VadAudioSlice[];
      fallbackPlain?: boolean;
      error?: string;
    }
  | {
      type: 'START_CHAT';
      context: VideoContext;
      summaryMarkdown: string;
      history: ChatTurn[];
      question: string;
      images?: string[];
      profileId?: string;
    }
  | {
      type: 'START_SERIES_SUMMARY';
      videoTitle: string;
      ownerName: string;
      entries: Array<{ page: number; partTitle: string; markdown: string }>;
      profileId?: string;
    }
  | {
      type: 'START_COMPARE_SUMMARY';
      entries: Array<{
        title: string;
        ownerName: string;
        duration: number;
        url: string;
        markdown: string;
      }>;
      profileId?: string;
    }
  | {
      type: 'START_HISTORY_QA';
      question: string;
      history: ChatTurn[];
      profileId?: string;
    }
  | {
      type: 'START_QUICK_PREVIEW';
      video: VideoIdentifier;
      titleHint?: string;
      ownerHint?: string;
      profileId?: string;
    }
  | {
      type: 'START_BATCH_DIGEST';
      videos: Array<{
        video: VideoIdentifier;
        title: string;
        ownerName: string;
        url: string;
      }>;
      profileId?: string;
    }
  | {
      type: 'ABORT';
    };

// Background -> Content Script Port 消息
export type ServerPortMessage =
  | {
      type: 'STATUS';
      phase:
        | 'fetching_video'
        | 'fetching_subtitle'
        | 'fetching_audio'
        | 'transcribing_audio'
        | 'fetching_comments'
        | 'generating';
      message: string;
    }
  | {
      type: 'NEED_LOCAL_VAD';
      requestId: string;
      audioBase64: string;
      mimeType: string;
      duration: number;
    }
  | {
      type: 'NEED_FALLBACK_CONFIRM';
      videoMeta: VideoBriefMeta;
      isLoggedIn: boolean;
      asrConfigured: boolean;
      reason: string;
    }
  | {
      type: 'CONTEXT_READY';
      context: VideoContext;
      modelLabel: string;
    }
  | {
      type: 'HISTORY_QA_SOURCES';
      sources: Array<{
        key: string;
        title: string;
        ownerName: string;
        url: string;
      }>;
    }
  | {
      type: 'CHUNK';
      delta: string;
    }
  | {
      type: 'DONE';
      usage?: TokenUsage;
      durationMs: number;
      /** 服务商原始结束原因；例如 stop / length / content_filter。 */
      finishReason?: string;
      /** 当服务商明确报告输出撞到 token 上限时为 true，不代表回答内容质量判断。 */
      truncated: boolean;
      /** 服务端未给出 finish_reason，回答可能未完整结束；与 truncated 不同，不代表已确认撞上限。 */
      incomplete?: boolean;
      /** 是否经过自动分段续写（additive，旧客户端忽略即可）。 */
      continued?: boolean;
      continuations?: number;
      /** 续写达到上限或无法继续时的温和说明，与正文分离。 */
      continuationNotice?: string;
    }
  | {
      type: 'ERROR';
      code: 'NO_CONFIG' | 'VIDEO_ERROR' | 'ASR_ERROR' | 'API_ERROR' | 'ABORTED';
      message: string;
    };

// Runtime 单次请求消息
export type RuntimeRequest =
  | {
    type: 'TEST_CONNECTION';
      profile: Pick<ModelProfile, 'baseUrl' | 'apiKey' | 'model'> & Partial<Pick<ModelProfile, 'providerId' | 'maxTokens'>>;
    }
  | {
      type: 'TEST_ASR_CONNECTION';
      asr: Pick<AsrConfig, 'presetId' | 'baseUrl' | 'apiKey' | 'model' | 'language' | 'whisperMirror'>;
    }
  | {
      type: 'OFFSCREEN_TRANSCRIBE_LOCAL_WHISPER';
      target: 'offscreen';
      requestId: string;
      audioBase64: string;
      mimeType: string;
      model: string;
      language: string;
      whisperMirror: WhisperMirrorMode;
    }
  | {
      type: 'OFFSCREEN_TEST_LOCAL_WHISPER';
      target: 'offscreen';
      model: string;
      whisperMirror: WhisperMirrorMode;
    }
  | {
      type: 'OFFSCREEN_DISPOSE_LOCAL_WHISPER';
      target: 'offscreen';
      specId?: WhisperModelSpec['id'];
    }
  | {
      type: 'DISPOSE_LOCAL_WHISPER_PIPELINE';
      specId?: WhisperModelSpec['id'];
    }
  | {
      type: 'LOCAL_WHISPER_STATUS_UPDATE';
      requestId: string;
      message: string;
    }
  | {
      type: 'OPEN_OPTIONS';
      section?: 'custom-templates';
    }
  | {
      type: 'GENERATE_CUSTOM_TEMPLATE';
      idea: string;
      profileId?: string;
    }
  | {
      type: 'GET_SETTINGS';
    }
  | {
      type: 'OFFSCREEN_OCR_SPRITES';
      target: 'offscreen';
      requestId: string;
      sprites: Array<{
        dataUrl: string;
        frames: Array<{
          id: string;
          seconds: number;
          sx: number;
          sy: number;
          sw: number;
          sh: number;
        }>;
      }>;
    }
  | {
      type: 'TRANSLATE_SUBTITLES';
      subtitles: Array<{ index: number; content: string }>;
      profileId?: string;
    }
  | {
      type: 'STORAGE_MUTATE';
      action: string;
      payload: Record<string, unknown>;
    }
  | {
      type: 'FETCH_COURSE_STORYBOARD_FRAMES';
      bvid: string;
      cid: number;
      targets: Array<{ key: string; seconds: number }>;
    }
  | {
      type: 'FETCH_COURSE_HD_STREAM';
      bvid?: string;
      cid?: number;
      epId?: number;
      page?: number;
    };

export interface FetchCourseHdStreamResult {
  ok: boolean;
  urls?: string[];
  quality?: number;
  durationSec?: number;
  resolvedCid?: number;
  error?: string;
}

export interface FetchCourseStoryboardFramesResult {
  ok: boolean;
  sprites?: Array<{ spriteIndex: number; dataUrl: string }>;
  frames?: Array<{
    key: string;
    targetSeconds: number;
    matchedSeconds: number;
    spriteIndex: number;
    sx: number;
    sy: number;
    sw: number;
    sh: number;
  }>;
  error?: string;
}


export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
  checks?: ConnectionCheck[];
  suggestedFixes?: string[];
}

export interface ConnectionCheck {
  id: 'config' | 'reachable' | 'auth' | 'model' | 'reply' | 'stream';
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface OffscreenOcrResult {
  ok: boolean;
  error?: string;
  frames?: Array<{
    id: string;
    seconds: number;
    text: string;
    confidence?: number;
  }>;
}

export interface TranslateSubtitlesResult {
  ok: boolean;
  translations?: Record<number, string>;
  error?: string;
}

export interface GenerateCustomTemplateResult {
  ok: boolean;
  template?: {
    label: string;
    shortDesc: string;
    prompt: string;
  };
  modelLabel?: string;
  error?: string;
}
