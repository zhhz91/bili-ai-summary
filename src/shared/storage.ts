import { stripCourseNoteEmbeddedImages } from './course-note-model';
import {
  DEFAULT_CUSTOM_PROMPT,
  LOCAL_WHISPER_MODELS,
  createDefaultAsrConfig,
  createDefaultProfile,
  createDefaultSettings,
  getDefaultSummaryModeForGroup,
  getSummaryModeGroupForMode,
  isSummaryModeInGroup,
  normalizeCustomPromptPresetId,
  normalizeCustomTemplates
} from './presets';
import type {
  AsrConfig,
  CustomPromptTemplate,
  ExtensionSettings,
  ModelProfile,
  ProviderPresetId,
  SavedHighlightItem,
  SummaryMode,
  SummaryHistoryEntry,
  TokenUsage,
  UsageStats,
  VideoContextSource
} from './types';

export const SETTINGS_STORAGE_KEY = 'bili_ai_summary_settings_v1';
export const HISTORY_STORAGE_KEY = 'bili_ai_summary_history_v1';
export const STATS_STORAGE_KEY = 'bili_ai_summary_stats_v1';
export const BOOKMARKS_STORAGE_KEY = 'bili_ai_summary_bookmarks_v1';

export const MAX_HISTORY_ENTRIES = 120;
export const MAX_BOOKMARK_ENTRIES = 500;
/** 本地历史中最多为最近 6 篇课程总结保留内联高清截帧，更早的课程仅剥离 data:image base64 防止 storage 膨胀与跨标签 IPC 卡顿（再次打开会自动离屏补回）。 */
export const MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES = 6;

export class StorageCapacityError extends Error {
  constructor(
    public readonly kind: 'history' | 'bookmarks',
    public readonly capacity: number
  ) {
    super(
      kind === 'history'
        ? `历史记录已达 ${capacity} 条上限，本次总结未保存。请先删除不需要的历史记录。`
        : `收藏已达 ${capacity} 条上限，本次收藏未保存。请先删除不需要的收藏。`
    );
    this.name = 'StorageCapacityError';
  }
}

const PROVIDER_IDS: ReadonlySet<string> = new Set<ProviderPresetId>([
  'siliconflow',
  'zhipu',
  'modelscope',
  'deepseek',
  'qwen',
  'moonshot',
  'gemini',
  'openai',
  'ollama',
  'custom'
]);
const SUMMARY_MODES: ReadonlySet<string> = new Set<SummaryMode>([
  'standard',
  'brief',
  'detailed',
  'classroom',
  'custom'
]);
const HISTORY_SOURCES: ReadonlySet<string> = new Set<VideoContextSource>([
  'subtitle',
  'asr',
  'fallback'
]);
const ASR_PRESET_IDS: ReadonlySet<string> = new Set(['siliconflow', 'local', 'openai', 'custom']);

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

function isFiniteNumber(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw);
}

/** 只接受带主机名的 http/https 绝对地址；javascript:/data: 等一律拒绝。 */
function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function normalizeTokenUsage(raw: unknown): TokenUsage | null {
  if (!isRecord(raw)) return null;
  const out: TokenUsage = {};
  const fields = ['promptTokens', 'completionTokens', 'totalTokens'] as const;
  for (const field of fields) {
    const value = raw[field];
    if (value === undefined) continue;
    if (!isFiniteNumber(value) || value < 0) return null;
    out[field] = value;
  }
  return out;
}

/** 校验并归一化历史记录；缺少关键字段或地址不安全的条目返回 null。 */
export function normalizeHistoryEntry(raw: unknown): SummaryHistoryEntry | null {
  if (!isRecord(raw)) return null;
  const requiredStrings = [
    'key',
    'videoKey',
    'bvid',
    'title',
    'partTitle',
    'ownerName',
    'modelLabel',
    'markdown'
  ] as const;
  for (const field of requiredStrings) {
    if (typeof raw[field] !== 'string') return null;
  }
  if (!(raw.key as string).trim() || !(raw.videoKey as string).trim()) return null;
  if (typeof raw.mode !== 'string' || !SUMMARY_MODES.has(raw.mode)) return null;
  if (typeof raw.source !== 'string' || !HISTORY_SOURCES.has(raw.source)) return null;
  const url = normalizeHttpUrl(raw.url);
  if (!url) return null;
  if (!isFiniteNumber(raw.page) || !Number.isInteger(raw.page) || raw.page < 1) return null;
  if (!isFiniteNumber(raw.duration) || raw.duration < 0) return null;
  if (!isFiniteNumber(raw.durationMs) || raw.durationMs < 0) return null;
  if (!isFiniteNumber(raw.updatedAt) || raw.updatedAt < 0) return null;
  if (raw.epId !== undefined && (!isFiniteNumber(raw.epId) || !Number.isInteger(raw.epId) || raw.epId < 0)) {
    return null;
  }
  if (raw.cid !== undefined && (!isFiniteNumber(raw.cid) || !Number.isInteger(raw.cid) || raw.cid < 0)) {
    return null;
  }
  let usage: TokenUsage | undefined;
  if (raw.usage !== undefined) {
    const normalizedUsage = normalizeTokenUsage(raw.usage);
    if (!normalizedUsage) return null;
    usage = normalizedUsage;
  }
  const mode = raw.mode as SummaryMode;
  // 只有旧历史本来没有分类标签；缺失时保持缺省，由读取方按模式推断，避免无谓改写旧数据。
  const modeGroup =
    raw.modeGroup === 'browse' || raw.modeGroup === 'study'
      ? getSummaryModeGroupForMode(mode, raw.modeGroup)
      : undefined;
  return {
    key: raw.key as string,
    videoKey: raw.videoKey as string,
    bvid: raw.bvid as string,
    ...(raw.cid !== undefined && raw.cid > 0 ? { cid: raw.cid as number } : {}),
    ...(raw.epId !== undefined ? { epId: raw.epId as number } : {}),
    page: raw.page,
    title: raw.title as string,
    partTitle: raw.partTitle as string,
    ownerName: raw.ownerName as string,
    duration: raw.duration,
    url,
    mode,
    ...(modeGroup ? { modeGroup } : {}),
    ...(raw.mode === 'custom' && normalizeCustomPromptPresetId(raw.customPromptPresetId)
      ? { customPromptPresetId: normalizeCustomPromptPresetId(raw.customPromptPresetId) }
      : {}),
    modelLabel: raw.modelLabel as string,
    source: raw.source as VideoContextSource,
    markdown: raw.markdown as string,
    durationMs: raw.durationMs,
    ...(usage ? { usage } : {}),
    updatedAt: raw.updatedAt
  };
}

/** 校验并归一化收藏条目；未知字段不会进入返回值，危险 jumpUrl 会使整条无效。 */
export function normalizeHighlightItem(raw: unknown): SavedHighlightItem | null {
  if (!isRecord(raw)) return null;
  if (raw.jumpUrl !== undefined && !normalizeHttpUrl(raw.jumpUrl)) return null;
  const requiredStrings = ['id', 'videoKey', 'bvid', 'title', 'ownerName', 'text', 'note'] as const;
  for (const field of requiredStrings) {
    if (typeof raw[field] !== 'string') return null;
  }
  if (!(raw.id as string).trim() || !(raw.videoKey as string).trim()) return null;
  const url = normalizeHttpUrl(raw.url);
  if (!url) return null;
  if (!isFiniteNumber(raw.page) || !Number.isInteger(raw.page) || raw.page < 1) return null;
  if (!isFiniteNumber(raw.createdAt) || raw.createdAt < 0) return null;
  if (raw.epId !== undefined && (!isFiniteNumber(raw.epId) || !Number.isInteger(raw.epId) || raw.epId < 0)) {
    return null;
  }
  if (raw.cid !== undefined && (!isFiniteNumber(raw.cid) || !Number.isInteger(raw.cid) || raw.cid < 0)) {
    return null;
  }
  if (raw.seconds !== undefined && (!isFiniteNumber(raw.seconds) || raw.seconds < 0)) return null;
  if (raw.timeLabel !== undefined && typeof raw.timeLabel !== 'string') return null;
  return {
    id: raw.id as string,
    videoKey: raw.videoKey as string,
    bvid: raw.bvid as string,
    ...(raw.cid !== undefined && raw.cid > 0 ? { cid: raw.cid as number } : {}),
    ...(raw.epId !== undefined ? { epId: raw.epId as number } : {}),
    page: raw.page,
    title: raw.title as string,
    ownerName: raw.ownerName as string,
    url,
    ...(raw.seconds !== undefined ? { seconds: raw.seconds as number } : {}),
    ...(raw.timeLabel !== undefined ? { timeLabel: raw.timeLabel as string } : {}),
    text: raw.text as string,
    note: raw.note as string,
    createdAt: raw.createdAt
  };
}

export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

// 所有写入都经过同一条串行队列（扩展页面通过后台消息集中执行），
// 避免「总结保存」「用量 +1」「选项页配置保存」等并发读改写互相覆盖。
let storageMutationChain: Promise<unknown> = Promise.resolve();
let storageMutationIsLocal = false;

/** background 启动时调用：后台自己的写入直接入本地串行队列，避免向自己发消息。 */
export function setStorageMutationLocalMode(): void {
  storageMutationIsLocal = true;
}

function enqueueStorageMutation<T>(task: () => Promise<T>): Promise<T> {
  const run = storageMutationChain.then(task, task);
  storageMutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function dispatchStorageMutation<T>(
  action: string,
  payload: Record<string, unknown>,
  direct: () => Promise<T>
): Promise<T> {
  if (storageMutationIsLocal || typeof chrome === 'undefined' || !chrome.runtime?.id) {
    return enqueueStorageMutation(direct);
  }
  const response = (await chrome.runtime.sendMessage({
    type: 'STORAGE_MUTATE',
    action,
    payload
  })) as { ok?: boolean; result?: T; error?: string } | undefined;
  if (!response?.ok) {
    throw new Error(response?.error || '保存本地数据失败，请稍后重试。');
  }
  return response.result as T;
}

export function isProfileConfigured(profile: ModelProfile | undefined | null): boolean {
  if (!profile) return false;
  if (!profile.baseUrl.trim() || !profile.model.trim()) return false;
  if (!isLocalEndpoint(profile.baseUrl) && !profile.apiKey.trim()) {
    return false;
  }
  return true;
}

export function isAsrConfigured(asr: AsrConfig | undefined | null): boolean {
  if (!asr || !asr.enabled) return false;
  if (asr.presetId === 'local') {
    return Boolean(asr.model.trim());
  }
  if (!asr.baseUrl.trim() || !asr.model.trim()) return false;
  if (!isLocalEndpoint(asr.baseUrl) && !asr.apiKey.trim()) {
    return false;
  }
  return true;
}

function normalizeLocalWhisperModelId(rawModel: string): string {
  const trimmed = rawModel.trim();
  const norm = trimmed.toLowerCase();
  if (!norm) return 'onnx-community/whisper-small';

  for (const spec of LOCAL_WHISPER_MODELS) {
    if (spec.id === norm || spec.repoId.toLowerCase() === norm) {
      return spec.repoId;
    }
    if (spec.aliases.some((alias) => alias.toLowerCase() === norm)) {
      return spec.repoId;
    }
  }
  if (norm.includes('turbo')) return 'onnx-community/whisper-large-v3-turbo';
  if (norm.includes('medium')) return 'Xenova/whisper-medium';
  if (norm.includes('small')) return 'onnx-community/whisper-small';
  if (norm.includes('base')) return 'onnx-community/whisper-base';
  if (norm.includes('tiny')) return 'onnx-community/whisper-tiny';
  return 'onnx-community/whisper-small';
}

function normalizeAsrConfig(raw: unknown): AsrConfig {
  const fallback = createDefaultAsrConfig();
  if (!raw || typeof raw !== 'object') return fallback;
  const d = raw as Partial<AsrConfig>;
  const presetId: AsrConfig['presetId'] =
    d.presetId === 'siliconflow' ||
    d.presetId === 'local' ||
    d.presetId === 'openai' ||
    d.presetId === 'custom'
      ? d.presetId
      : fallback.presetId;

  const isBuiltinLocal = presetId === 'local';
  const rawBaseUrl = typeof d.baseUrl === 'string' ? d.baseUrl : fallback.baseUrl;
  const rawModel = typeof d.model === 'string' ? d.model : fallback.model;

  return {
    enabled: Boolean(d.enabled),
    presetId,
    // 平滑迁移旧版外部脚本本地地址到浏览器内置离线 Whisper
    baseUrl: isBuiltinLocal ? 'browser://local-whisper' : rawBaseUrl,
    apiKey: isBuiltinLocal ? '' : typeof d.apiKey === 'string' ? d.apiKey : '',
    model: isBuiltinLocal ? normalizeLocalWhisperModelId(rawModel) : rawModel,
    language: typeof d.language === 'string' ? d.language.trim() : fallback.language,
    enableVadTimestamps:
      typeof d.enableVadTimestamps === 'boolean'
        ? d.enableVadTimestamps
        : fallback.enableVadTimestamps,
    whisperMirror: d.whisperMirror === 'official' ? 'official' : 'mirror'
  };
}

export function normalizeSettings(raw: unknown): ExtensionSettings {
  const fallback = createDefaultSettings();
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }

  const data = raw as Partial<ExtensionSettings>;
  const profiles: ModelProfile[] =
    Array.isArray(data.profiles) && data.profiles.length > 0
      ? data.profiles.map((p, index) => ({
          id: typeof p?.id === 'string' && p.id.trim() ? p.id : `profile-${index + 1}`,
          name: typeof p?.name === 'string' && p.name.trim() ? p.name : `模型配置 ${index + 1}`,
          providerId: PROVIDER_IDS.has(p?.providerId ?? '') ? (p.providerId as ProviderPresetId) : 'custom',
          baseUrl: typeof p?.baseUrl === 'string' ? p.baseUrl : '',
          apiKey: typeof p?.apiKey === 'string' ? p.apiKey : '',
          model: typeof p?.model === 'string' ? p.model : '',
          temperature:
            typeof p?.temperature === 'number' && Number.isFinite(p.temperature)
              ? Math.max(0, Math.min(2, p.temperature))
              : 0.3,
          maxTokens:
            typeof p?.maxTokens === 'number' && Number.isFinite(p.maxTokens)
              ? Math.max(256, Math.min(32768, Math.round(p.maxTokens)))
              : 4096
        }))
      : [createDefaultProfile()];

  const activeExists = profiles.some((p) => p.id === data.activeProfileId);
  // 旧版没有 onboardingCompleted；已经有可用模型配置的用户不应被首次向导打断。
  const isLegacyConfigured =
    typeof data.onboardingCompleted !== 'boolean' && profiles.some((p) => isProfileConfigured(p));
  const selectedMode: SummaryMode =
    data.defaultMode === 'standard' ||
    data.defaultMode === 'brief' ||
    data.defaultMode === 'detailed' ||
    data.defaultMode === 'classroom' ||
    data.defaultMode === 'custom'
      ? data.defaultMode
      : fallback.defaultMode;
  // 旧配置没有大类：课堂→学习，其余→正常刷视频。已有大类但模式不属于它时回退到该组默认模式。
  const selectedGroup =
    data.defaultModeGroup === 'browse' || data.defaultModeGroup === 'study'
      ? data.defaultModeGroup
      : selectedMode === 'classroom'
        ? 'study'
        : 'browse';
  const defaultMode = isSummaryModeInGroup(selectedGroup, selectedMode)
    ? selectedMode
    : getDefaultSummaryModeForGroup(selectedGroup);

  const legacyCustomPrompt = typeof data.customPrompt === 'string' ? data.customPrompt : '';
  let customTemplates: CustomPromptTemplate[];
  if (Array.isArray(data.customTemplates)) {
    customTemplates = normalizeCustomTemplates(data.customTemplates);
  } else if (legacyCustomPrompt.trim() && legacyCustomPrompt.trim() !== DEFAULT_CUSTOM_PROMPT.trim()) {
    // 升级迁移：保留旧版用户手写过的自定义提示词作为首个自定义模板；未改过的旧默认值不强加。
    customTemplates = [
      {
        id: 'legacy-mine',
        label: '我的提示词',
        shortDesc: '从旧版自定义提示词自动迁移',
        prompt: legacyCustomPrompt.trim().slice(0, 8000),
        createdAt: 0,
        updatedAt: 0
      }
    ];
  } else {
    customTemplates = [];
  }
  const requestedPresetId = normalizeCustomPromptPresetId(data.customPromptPresetId);
  const customPromptPresetId =
    customTemplates.length > 0
      ? customTemplates.some((tpl) => tpl.id === requestedPresetId)
        ? requestedPresetId
        : customTemplates[0].id
      : '';

  return {
    activeProfileId: activeExists && data.activeProfileId ? data.activeProfileId : profiles[0].id,
    profiles,
    defaultMode,
    defaultModeGroup: selectedGroup,
    customPrompt: legacyCustomPrompt,
    customTemplates,
    customPromptPresetId,
    autoFallbackWithoutSubtitle: Boolean(data.autoFallbackWithoutSubtitle),
    maxContentChars:
      typeof data.maxContentChars === 'number' && Number.isFinite(data.maxContentChars)
        ? Math.max(4000, Math.min(120000, Math.round(data.maxContentChars)))
        : fallback.maxContentChars,
    theme:
      data.theme === 'light' || data.theme === 'dark' || data.theme === 'auto'
        ? data.theme
        : 'auto',
    drawerWidth:
      typeof data.drawerWidth === 'number' && Number.isFinite(data.drawerWidth)
        ? Math.max(320, Math.min(1100, Math.round(data.drawerWidth)))
        : fallback.drawerWidth,
    enableProgressMarkers:
      typeof data.enableProgressMarkers === 'boolean'
        ? data.enableProgressMarkers
        : fallback.enableProgressMarkers,
    detectSponsorSegments: Boolean(data.detectSponsorSegments),
    enableSponsorSkipPrompt:
      typeof data.enableSponsorSkipPrompt === 'boolean'
        ? data.enableSponsorSkipPrompt
        : fallback.enableSponsorSkipPrompt,
    enableCommentCrossCheck:
      typeof data.enableCommentCrossCheck === 'boolean'
        ? data.enableCommentCrossCheck
        : fallback.enableCommentCrossCheck,
    enableBrowsePreview:
      typeof data.enableBrowsePreview === 'boolean'
        ? data.enableBrowsePreview
        : fallback.enableBrowsePreview,
    enableFloatingChat:
      typeof data.enableFloatingChat === 'boolean'
        ? data.enableFloatingChat
        : fallback.enableFloatingChat,
    floatingChatIdleOpacity:
      typeof data.floatingChatIdleOpacity === 'number' && Number.isFinite(data.floatingChatIdleOpacity)
        ? Math.max(0.1, Math.min(1, Math.round(data.floatingChatIdleOpacity * 100) / 100))
        : fallback.floatingChatIdleOpacity,
    floatingChatAutoPause:
      typeof data.floatingChatAutoPause === 'boolean'
        ? data.floatingChatAutoPause
        : fallback.floatingChatAutoPause,
    enableVisualEvidence:
      typeof data.enableVisualEvidence === 'boolean'
        ? data.enableVisualEvidence
        : fallback.enableVisualEvidence,
    continuationMode:
      data.continuationMode === 'off' || data.continuationMode === 'auto'
        ? data.continuationMode
        : fallback.continuationMode,
    maxContinuations:
      typeof data.maxContinuations === 'number' && Number.isFinite(data.maxContinuations)
        ? Math.max(1, Math.min(4, Math.round(data.maxContinuations)))
        : fallback.maxContinuations,
    onboardingCompleted:
      typeof data.onboardingCompleted === 'boolean'
        ? data.onboardingCompleted
        : isLegacyConfigured || fallback.onboardingCompleted,
    asr: normalizeAsrConfig(data.asr)
  };
}

/** v1 备份里的设置必须是完整且类型正确的对象；旧版顶层 profiles 仍走兼容归一化。 */
function normalizeImportedSettingsV1(raw: unknown): ExtensionSettings {
  const fail = (field: string): never => {
    throw new Error(`备份中的设置字段「${field}」缺失或类型无效。`);
  };
  if (!isRecord(raw)) return fail('settings');
  if (typeof raw.activeProfileId !== 'string' || !raw.activeProfileId.trim()) {
    return fail('activeProfileId');
  }
  if (!Array.isArray(raw.profiles) || raw.profiles.length === 0) return fail('profiles');
  raw.profiles.forEach((profile, index) => {
    if (!isRecord(profile)) return fail(`profiles[${index}]`);
    for (const field of ['id', 'name', 'baseUrl', 'apiKey', 'model'] as const) {
      if (typeof profile[field] !== 'string') fail(`profiles[${index}].${field}`);
    }
    if (!(profile.id as string).trim() || !(profile.name as string).trim()) fail(`profiles[${index}].id/name`);
    if (typeof profile.providerId !== 'string' || !PROVIDER_IDS.has(profile.providerId)) {
      return fail(`profiles[${index}].providerId`);
    }
    if (!isFiniteNumber(profile.temperature)) fail(`profiles[${index}].temperature`);
    if (!isFiniteNumber(profile.maxTokens)) fail(`profiles[${index}].maxTokens`);
  });
  if (typeof raw.defaultMode !== 'string' || !SUMMARY_MODES.has(raw.defaultMode)) {
    return fail('defaultMode');
  }
  if (
    raw.defaultModeGroup !== undefined &&
    raw.defaultModeGroup !== 'browse' &&
    raw.defaultModeGroup !== 'study'
  ) {
    return fail('defaultModeGroup');
  }
  if (typeof raw.customPrompt !== 'string') return fail('customPrompt');
  if (raw.customTemplates !== undefined && !Array.isArray(raw.customTemplates)) {
    fail('customTemplates');
  }
  for (const field of [
    'autoFallbackWithoutSubtitle',
    'enableProgressMarkers',
    'detectSponsorSegments',
    'enableSponsorSkipPrompt',
    'enableCommentCrossCheck',
    'enableBrowsePreview'
  ] as const) {
    if (typeof raw[field] !== 'boolean') fail(field);
  }
  // v0.3 新字段对旧备份可选；一旦出现就必须类型合法，防止坏配置被静默写入。
  if (raw.enableVisualEvidence !== undefined && typeof raw.enableVisualEvidence !== 'boolean') {
    fail('enableVisualEvidence');
  }
  if (raw.enableFloatingChat !== undefined && typeof raw.enableFloatingChat !== 'boolean') {
    fail('enableFloatingChat');
  }
  if (raw.floatingChatIdleOpacity !== undefined && !isFiniteNumber(raw.floatingChatIdleOpacity)) {
    fail('floatingChatIdleOpacity');
  }
  if (raw.floatingChatAutoPause !== undefined && typeof raw.floatingChatAutoPause !== 'boolean') {
    fail('floatingChatAutoPause');
  }
  if (raw.onboardingCompleted !== undefined && typeof raw.onboardingCompleted !== 'boolean') {
    fail('onboardingCompleted');
  }
  if (
    raw.continuationMode !== undefined &&
    raw.continuationMode !== 'off' &&
    raw.continuationMode !== 'auto'
  ) {
    fail('continuationMode');
  }
  if (raw.maxContinuations !== undefined && !isFiniteNumber(raw.maxContinuations)) {
    fail('maxContinuations');
  }
  if (!isFiniteNumber(raw.maxContentChars)) return fail('maxContentChars');
  if (raw.theme !== 'auto' && raw.theme !== 'light' && raw.theme !== 'dark') return fail('theme');
  if (!isFiniteNumber(raw.drawerWidth)) return fail('drawerWidth');
  const asr = raw.asr;
  if (!isRecord(asr)) return fail('asr');
  if (typeof asr.enabled !== 'boolean') fail('asr.enabled');
  if (typeof asr.presetId !== 'string' || !ASR_PRESET_IDS.has(asr.presetId)) fail('asr.presetId');
  for (const field of ['baseUrl', 'apiKey', 'model', 'language'] as const) {
    if (typeof asr[field] !== 'string') fail(`asr.${field}`);
  }
  if (typeof asr.enableVadTimestamps !== 'boolean') fail('asr.enableVadTimestamps');
  if (
    asr.whisperMirror !== undefined &&
    asr.whisperMirror !== 'mirror' &&
    asr.whisperMirror !== 'official'
  ) {
    fail('asr.whisperMirror');
  }
  return normalizeSettings(raw);
}

/**
 * 计算相对基线的脏字段。选项页据此只提交用户真正改过的字段，
 * 后台再与最新快照合并，避免整份旧表单覆盖其他标签页刚保存的设置。
 */
export function getDirtySettingsPatch(
  baseline: ExtensionSettings,
  candidate: ExtensionSettings
): Partial<ExtensionSettings> {
  const base = normalizeSettings(baseline);
  const next = normalizeSettings(candidate);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(next) as Array<keyof ExtensionSettings>) {
    if (JSON.stringify(base[key]) !== JSON.stringify(next[key])) patch[key] = next[key];
  }
  return patch as Partial<ExtensionSettings>;
}

export function getActiveProfile(
  settings: ExtensionSettings,
  preferredId?: string
): ModelProfile {
  if (preferredId) {
    const matched = settings.profiles.find((p) => p.id === preferredId);
    if (matched) return matched;
  }
  return (
    settings.profiles.find((p) => p.id === settings.activeProfileId) ??
    settings.profiles[0] ??
    createDefaultProfile()
  );
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const result = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  return normalizeSettings(result[SETTINGS_STORAGE_KEY]);
}

export async function saveSettings(settings: ExtensionSettings): Promise<ExtensionSettings> {
  const normalized = normalizeSettings(settings);
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: normalized });
  return normalized;
}

/**
 * 串行合并局部配置（activeProfileId、drawerWidth 等），不覆盖其他标签页刚保存的字段。
 */
export async function patchSettings(
  patch: Partial<ExtensionSettings>,
  preserveKeys: Array<'drawerWidth'> = []
): Promise<ExtensionSettings> {
  return dispatchStorageMutation('settings.patch', { patch, preserveKeys }, async () => {
    const latest = await loadSettings();
    const next = normalizeSettings({ ...latest, ...patch });
    for (const key of preserveKeys) {
      (next as unknown as Record<string, unknown>)[key] = latest[key];
    }
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
    return next;
  });
}

/** 选项页保存一份完整表单，但保留 B 站抽屉刚调整的 drawerWidth。 */
export async function saveSettingsPreserving(
  candidate: ExtensionSettings,
  preserveKeys: Array<'drawerWidth'> = []
): Promise<ExtensionSettings> {
  return dispatchStorageMutation('settings.savePreserving', { candidate, preserveKeys }, async () => {
    const latest = await loadSettings();
    const next = { ...normalizeSettings(candidate), ...Object.fromEntries(preserveKeys.map((key) => [key, latest[key]])) };
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
    return next;
  });
}

// ==================== 历史总结记录持久化 ====================

export async function loadHistory(): Promise<SummaryHistoryEntry[]> {
  const result = await chrome.storage.local.get(HISTORY_STORAGE_KEY);
  const raw = result[HISTORY_STORAGE_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeHistoryEntry).filter((item): item is SummaryHistoryEntry => item !== null);
}

export async function upsertHistoryEntry(entry: SummaryHistoryEntry): Promise<SummaryHistoryEntry[]> {
  return dispatchStorageMutation('history.upsert', { entry }, async () => {
    const normalized = normalizeHistoryEntry(entry);
    if (!normalized) throw new Error('历史记录格式无效，未保存。');
    const list = await loadHistory();
    const filtered = list.filter((item) => item.key !== normalized.key);
    if (filtered.length >= MAX_HISTORY_ENTRIES) {
      throw new StorageCapacityError('history', MAX_HISTORY_ENTRIES);
    }
    const rawNext = [normalized, ...filtered];
    let persistedClassroomWithImages = 0;
    const next = rawNext.map((item) => {
      if (item.mode !== 'classroom' || !item.markdown.includes('data:image/')) {
        return item;
      }
      persistedClassroomWithImages++;
      if (persistedClassroomWithImages <= MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES) {
        return item;
      }
      const compacted = stripCourseNoteEmbeddedImages(item.markdown);
      return compacted === item.markdown ? item : { ...item, markdown: compacted };
    });
    await chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: next });
    return next;
  });
}

export async function findHistoryByVideoAndMode(
  videoKey: string,
  mode: string,
  customPromptPresetId?: unknown
): Promise<SummaryHistoryEntry | null> {
  const list = await loadHistory();
  const wantedPreset = normalizeCustomPromptPresetId(customPromptPresetId);
  const normalizedWanted = wantedPreset === 'mine' ? '' : wantedPreset;
  return (
    list.find((item) => {
      if (item.videoKey !== videoKey || item.mode !== mode) return false;
      if (mode !== 'custom') return true;
      const itemPreset = normalizeCustomPromptPresetId(item.customPromptPresetId);
      const normalizedItem = itemPreset === 'mine' ? '' : itemPreset;
      return normalizedItem === normalizedWanted;
    }) ?? null
  );
}

export async function deleteHistoryEntry(key: string): Promise<SummaryHistoryEntry[]> {
  return dispatchStorageMutation('history.delete', { key }, async () => {
    const list = await loadHistory();
    const next = list.filter((item) => item.key !== key);
    await chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: next });
    return next;
  });
}

export async function clearHistory(): Promise<void> {
  await dispatchStorageMutation('history.clear', {}, async () => {
    await chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: [] });
  });
}

// ==================== 批注与要点收藏（跨视频知识库） ====================

export async function loadBookmarks(): Promise<SavedHighlightItem[]> {
  const result = await chrome.storage.local.get(BOOKMARKS_STORAGE_KEY);
  const raw = result[BOOKMARKS_STORAGE_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeHighlightItem).filter((item): item is SavedHighlightItem => item !== null);
}

export async function addBookmarkItem(item: SavedHighlightItem): Promise<SavedHighlightItem[]> {
  return dispatchStorageMutation('bookmarks.add', { item }, async () => {
    const normalized = normalizeHighlightItem(item);
    if (!normalized) throw new Error('收藏内容格式无效，未保存。');
    const list = await loadBookmarks();
    const deduped = list.filter(
      (existing) => !(existing.videoKey === normalized.videoKey && existing.text === normalized.text)
    );
    if (deduped.length >= MAX_BOOKMARK_ENTRIES) {
      throw new StorageCapacityError('bookmarks', MAX_BOOKMARK_ENTRIES);
    }
    const next = [normalized, ...deduped];
    await chrome.storage.local.set({ [BOOKMARKS_STORAGE_KEY]: next });
    return next;
  });
}

export async function updateBookmarkNote(id: string, note: string): Promise<SavedHighlightItem[]> {
  return dispatchStorageMutation('bookmarks.updateNote', { id, note }, async () => {
    const list = await loadBookmarks();
    const next = list.map((item) => (item.id === id ? { ...item, note } : item));
    await chrome.storage.local.set({ [BOOKMARKS_STORAGE_KEY]: next });
    return next;
  });
}

export async function deleteBookmarkItem(id: string): Promise<SavedHighlightItem[]> {
  return dispatchStorageMutation('bookmarks.delete', { id }, async () => {
    const list = await loadBookmarks();
    const next = list.filter((item) => item.id !== id);
    await chrome.storage.local.set({ [BOOKMARKS_STORAGE_KEY]: next });
    return next;
  });
}

export async function clearBookmarks(): Promise<void> {
  await dispatchStorageMutation('bookmarks.clear', {}, async () => {
    await chrome.storage.local.set({ [BOOKMARKS_STORAGE_KEY]: [] });
  });
}

// ==================== 用量统计持久化 ====================

export function createEmptyUsageStats(): UsageStats {
  return {
    totalSummaries: 0,
    totalChats: 0,
    totalTranslations: 0,
    totalAsrRuns: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    lastUpdatedAt: 0
  };
}

export async function loadUsageStats(): Promise<UsageStats> {
  const result = await chrome.storage.local.get(STATS_STORAGE_KEY);
  const raw = result[STATS_STORAGE_KEY] as Partial<UsageStats> | undefined;
  if (!raw || typeof raw !== 'object') return createEmptyUsageStats();
  return {
    totalSummaries: Number(raw.totalSummaries) || 0,
    totalChats: Number(raw.totalChats) || 0,
    totalTranslations: Number(raw.totalTranslations) || 0,
    totalAsrRuns: Number(raw.totalAsrRuns) || 0,
    promptTokens: Number(raw.promptTokens) || 0,
    completionTokens: Number(raw.completionTokens) || 0,
    totalTokens: Number(raw.totalTokens) || 0,
    lastUpdatedAt: Number(raw.lastUpdatedAt) || 0
  };
}

export async function recordUsageStats(delta: {
  kind: 'summary' | 'chat' | 'translation' | 'asr';
  usage?: TokenUsage;
}): Promise<UsageStats> {
  return dispatchStorageMutation('stats.record', { delta }, async () => {
    const current = await loadUsageStats();
    if (delta.kind === 'summary') current.totalSummaries += 1;
    if (delta.kind === 'chat') current.totalChats += 1;
    if (delta.kind === 'translation') current.totalTranslations += 1;
    if (delta.kind === 'asr') current.totalAsrRuns += 1;

    if (delta.usage) {
      const pt = Number(delta.usage.promptTokens) || 0;
      const ct = Number(delta.usage.completionTokens) || 0;
      const tt = Number(delta.usage.totalTokens) || pt + ct;
      current.promptTokens += pt;
      current.completionTokens += ct;
      current.totalTokens += tt;
    }
    current.lastUpdatedAt = Date.now();
    await chrome.storage.local.set({ [STATS_STORAGE_KEY]: current });
    return current;
  });
}

export async function resetUsageStats(): Promise<UsageStats> {
  return dispatchStorageMutation('stats.reset', {}, async () => {
    const empty = createEmptyUsageStats();
    await chrome.storage.local.set({ [STATS_STORAGE_KEY]: empty });
    return empty;
  });
}

// ==================== 配置与知识库备份导入 / 导出 ====================

export interface ExportedConfigBundle {
  schema: 'bili-ai-summary-config-v1';
  exportedAt: string;
  includeSecrets: boolean;
  settings: ExtensionSettings;
  history?: SummaryHistoryEntry[];
  bookmarks?: SavedHighlightItem[];
}

export interface ImportedBackupPayload {
  settings: ExtensionSettings;
  history: SummaryHistoryEntry[];
  bookmarks: SavedHighlightItem[];
  report: BackupParseReport;
}

export interface BackupParseReport {
  schema: 'bili-ai-summary-config-v1' | 'legacy-settings';
  historyTotal: number;
  historyAccepted: number;
  historyRejected: number;
  bookmarksTotal: number;
  bookmarksAccepted: number;
  bookmarksRejected: number;
}

export interface MergeImportedDataResult {
  /** 最终真正保留下来、且为导入新增的历史/收藏条数（旧字段，语义修正为实际保留数）。 */
  historyAdded: number;
  bookmarksAdded: number;
  /** 导入中较新、覆盖本地旧记录且最终保留的历史条数。 */
  historyUpdated: number;
  /** 实际写入存储的导入历史数（新增 + 更新），不含被容量淘汰或被更新版本覆盖的条目。 */
  historyRestored: number;
  bookmarksRestored: number;
  historyRejected: number;
  bookmarksRejected: number;
  historyDuplicatesIgnored: number;
  bookmarksDuplicatesIgnored: number;
  /** 合并完成后的最终保留数量。 */
  historyKept: number;
  bookmarksKept: number;
  /** 合并时因容量上限被淘汰的条目总数（可能包含本地原有和导入条目）。 */
  historyEvicted: number;
  bookmarksEvicted: number;
  /** 其中来自本次导入、因容量上限未能恢复的条数。 */
  historyImportedEvicted: number;
  bookmarksImportedEvicted: number;
  /** 仅当本次调用同时写入导入设置时返回：实际落盘的设置快照。 */
  settings?: ExtensionSettings;
}

function collectValidEntries<T>(
  raw: unknown,
  normalize: (item: unknown) => T | null
): { items: T[]; rejected: number } {
  const items: T[] = [];
  let rejected = 0;
  for (const item of raw as unknown[]) {
    const normalized = normalize(item);
    if (normalized) items.push(normalized);
    else rejected++;
  }
  return { items, rejected };
}

export function serializeSettingsForExport(
  settings: ExtensionSettings,
  includeSecrets: boolean,
  extra?: {
    history?: SummaryHistoryEntry[];
    bookmarks?: SavedHighlightItem[];
  }
): string {
  const cloned = normalizeSettings(settings);
  if (!includeSecrets) {
    cloned.profiles = cloned.profiles.map((p) => ({ ...p, apiKey: '' }));
    cloned.asr = { ...cloned.asr, apiKey: '' };
  }
  const history = extra?.history
    ? extra.history.map(normalizeHistoryEntry).filter((item): item is SummaryHistoryEntry => item !== null).slice(0, MAX_HISTORY_ENTRIES)
    : undefined;
  const bookmarks = extra?.bookmarks
    ? extra.bookmarks.map(normalizeHighlightItem).filter((item): item is SavedHighlightItem => item !== null).slice(0, MAX_BOOKMARK_ENTRIES)
    : undefined;
  const bundle: ExportedConfigBundle = {
    schema: 'bili-ai-summary-config-v1',
    exportedAt: new Date().toISOString(),
    includeSecrets,
    settings: cloned,
    ...(history ? { history } : {}),
    ...(bookmarks ? { bookmarks } : {})
  };
  return JSON.stringify(bundle, null, 2);
}

export function parseImportedBackup(rawJson: string): ImportedBackupPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('JSON 格式无效，请确认导入的是有效的配置文件。');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('配置文件内容格式不正确。');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== undefined) {
    if (obj.schema !== 'bili-ai-summary-config-v1') {
      throw new Error('不支持的备份版本，请使用本插件导出的 v1 配置备份。');
    }
    if (obj.history !== undefined && !Array.isArray(obj.history)) {
      throw new Error('备份中的 history 字段不是数组。');
    }
    if (obj.bookmarks !== undefined && !Array.isArray(obj.bookmarks)) {
      throw new Error('备份中的 bookmarks 字段不是数组。');
    }
    const rawHistory = (obj.history ?? []) as unknown[];
    const rawBookmarks = (obj.bookmarks ?? []) as unknown[];
    const historyResult = collectValidEntries(rawHistory, normalizeHistoryEntry);
    const bookmarksResult = collectValidEntries(rawBookmarks, normalizeHighlightItem);
    return {
      settings: normalizeImportedSettingsV1(obj.settings),
      history: historyResult.items,
      bookmarks: bookmarksResult.items,
      report: {
        schema: 'bili-ai-summary-config-v1',
        historyTotal: rawHistory.length,
        historyAccepted: historyResult.items.length,
        historyRejected: historyResult.rejected,
        bookmarksTotal: rawBookmarks.length,
        bookmarksAccepted: bookmarksResult.items.length,
        bookmarksRejected: bookmarksResult.rejected
      }
    };
  }
  if (Array.isArray(obj.profiles)) {
    return {
      settings: normalizeSettings(obj),
      history: [],
      bookmarks: [],
      report: {
        schema: 'legacy-settings',
        historyTotal: 0,
        historyAccepted: 0,
        historyRejected: 0,
        bookmarksTotal: 0,
        bookmarksAccepted: 0,
        bookmarksRejected: 0
      }
    };
  }
  throw new Error('无法识别该配置文件结构，请导入由本插件导出的配置 JSON。');
}

export function parseImportedSettings(rawJson: string): ExtensionSettings {
  return parseImportedBackup(rawJson).settings;
}

/**
 * 将导入的历史记录与跨视频知识库收藏与本地现有数据合并去重并持久化。
 */
export async function mergeImportedData(data: {
  history?: SummaryHistoryEntry[];
  bookmarks?: SavedHighlightItem[];
  /**
   * 可选：与历史/收藏合并同批写入的导入设置。
   * 整个读取-合并-写入在 background 的唯一串行队列内完成，并只调用一次 storage.local.set。
   */
  importedSettings?: ExtensionSettings;
  /** importedSettings 同时落盘时要保留为后台最新值的字段（例如其他页刚调整的 drawerWidth）。 */
  preserveKeys?: Array<'drawerWidth'>;
}): Promise<MergeImportedDataResult> {
  return dispatchStorageMutation('data.merge', { data }, async () => {
    type HistoryCandidate = { item: SummaryHistoryEntry; imported: boolean; replacedExisting: boolean };
    type BookmarkCandidate = { item: SavedHighlightItem; imported: boolean };

    const existingHistory = await loadHistory();
    const existingBookmarks = await loadBookmarks();
    const incomingHistory = Array.isArray(data.history) ? data.history : [];
    const incomingBookmarks = Array.isArray(data.bookmarks) ? data.bookmarks : [];
    const touchesHistory = incomingHistory.length > 0;
    const touchesBookmarks = incomingBookmarks.length > 0;

    let historyRejected = 0;
    let historyDuplicatesIgnored = 0;
    let historyAdded = 0;
    let historyUpdated = 0;
    let historyEvicted = 0;
    let historyImportedEvicted = 0;
    let historyKept = existingHistory.length;
    let mergedHistory: SummaryHistoryEntry[] | null = null;
    if (touchesHistory) {
      const map = new Map<string, HistoryCandidate>();
      for (const item of existingHistory) {
        map.set(item.key, { item, imported: false, replacedExisting: false });
      }
      for (const raw of incomingHistory) {
        const item = normalizeHistoryEntry(raw);
        if (!item) {
          historyRejected++;
          continue;
        }
        const prev = map.get(item.key);
        if (!prev) {
          map.set(item.key, { item, imported: true, replacedExisting: false });
        } else if (item.updatedAt > prev.item.updatedAt) {
          map.set(item.key, {
            item,
            imported: true,
            replacedExisting: prev.imported ? prev.replacedExisting : true
          });
        } else {
          historyDuplicatesIgnored++;
        }
      }
      const sorted = [...map.values()].sort((a, b) => b.item.updatedAt - a.item.updatedAt);
      const kept = sorted.slice(0, MAX_HISTORY_ENTRIES);
      const dropped = sorted.slice(MAX_HISTORY_ENTRIES);
      mergedHistory = kept.map((entry) => entry.item);
      historyKept = mergedHistory.length;
      historyEvicted = dropped.length;
      for (const entry of kept) {
        if (!entry.imported) continue;
        if (entry.replacedExisting) historyUpdated++;
        else historyAdded++;
      }
      historyImportedEvicted = dropped.filter((entry) => entry.imported).length;
    }

    let bookmarksRejected = 0;
    let bookmarksDuplicatesIgnored = 0;
    let bookmarksAdded = 0;
    let bookmarksEvicted = 0;
    let bookmarksImportedEvicted = 0;
    let bookmarksKept = existingBookmarks.length;
    let mergedBookmarks: SavedHighlightItem[] | null = null;
    if (touchesBookmarks) {
      const map = new Map<string, BookmarkCandidate>();
      const dedupeKey = (item: SavedHighlightItem): string => `${item.videoKey}::${item.text}`;
      for (const item of existingBookmarks) {
        map.set(dedupeKey(item), { item, imported: false });
      }
      for (const raw of incomingBookmarks) {
        const item = normalizeHighlightItem(raw);
        if (!item) {
          bookmarksRejected++;
          continue;
        }
        const key = dedupeKey(item);
        if (map.has(key)) {
          bookmarksDuplicatesIgnored++;
          continue;
        }
        map.set(key, { item, imported: true });
      }
      const sorted = [...map.values()].sort((a, b) => b.item.createdAt - a.item.createdAt);
      const kept = sorted.slice(0, MAX_BOOKMARK_ENTRIES);
      const dropped = sorted.slice(MAX_BOOKMARK_ENTRIES);
      mergedBookmarks = kept.map((entry) => entry.item);
      bookmarksKept = mergedBookmarks.length;
      bookmarksEvicted = dropped.length;
      bookmarksAdded = kept.filter((entry) => entry.imported).length;
      bookmarksImportedEvicted = dropped.filter((entry) => entry.imported).length;
    }

    let savedSettings: ExtensionSettings | undefined;
    // 设置、历史与收藏在同一次 storage.local.set 中落盘，避免只成功一半后误报“全部失败/全部成功”。
    const writes: Record<string, unknown> = {};
    if (mergedHistory) writes[HISTORY_STORAGE_KEY] = mergedHistory;
    if (mergedBookmarks) writes[BOOKMARKS_STORAGE_KEY] = mergedBookmarks;
    if (data.importedSettings !== undefined) {
      const latestSettings = await loadSettings();
      savedSettings = normalizeSettings(data.importedSettings);
      for (const key of data.preserveKeys ?? []) {
        (savedSettings as unknown as Record<string, unknown>)[key] = latestSettings[key];
      }
      writes[SETTINGS_STORAGE_KEY] = savedSettings;
    }
    if (Object.keys(writes).length > 0) await chrome.storage.local.set(writes);

    return {
      historyAdded,
      bookmarksAdded,
      historyUpdated,
      historyRestored: historyAdded + historyUpdated,
      bookmarksRestored: bookmarksAdded,
      historyRejected,
      bookmarksRejected,
      historyDuplicatesIgnored,
      bookmarksDuplicatesIgnored,
      historyKept,
      bookmarksKept,
      historyEvicted,
      bookmarksEvicted,
      historyImportedEvicted,
      bookmarksImportedEvicted,
      ...(savedSettings ? { settings: savedSettings } : {})
    };
  });
}
