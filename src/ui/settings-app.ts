import {
  ASR_PRESETS,
  ASR_RECOMMENDATIONS,
  LOCAL_WHISPER_MODELS,
  MAX_CUSTOM_TEMPLATES,
  PROVIDER_PRESETS,
  SUMMARY_MODE_GROUP_OPTIONS,
  createCustomTemplateId,
  formatDefaultModeSummary,
  getAsrPresetById,
  getDefaultSummaryModeForGroup,
  getPresetById,
  getSummaryModeGroupOption,
  getSummaryModeOptionsForGroup,
  isSummaryModeInGroup,
  normalizeCustomPromptPresetId,
  normalizeSummaryModeGroup
} from '../shared/presets';
import {
  MAX_BOOKMARK_ENTRIES,
  MAX_HISTORY_ENTRIES,
  SETTINGS_STORAGE_KEY,
  getDirtySettingsPatch,
  getActiveProfile,
  isLocalEndpoint,
  loadBookmarks,
  loadHistory,
  loadSettings,
  loadUsageStats,
  mergeImportedData,
  normalizeSettings,
  patchSettings,
  parseImportedBackup,
  resetUsageStats,
  serializeSettingsForExport
} from '../shared/storage';
import {
  formatHostAccessError,
  insecureEndpointReason,
  permissionPatternsForUrls,
  requestHostAccess,
  whisperDownloadPatterns
} from '../shared/net-permissions';
import {
  MAX_CONTINUATION_LIMIT,
  OUTPUT_BUDGET_RECOMMENDATIONS,
  getBudgetGuidance,
  getOutputBudgetTier,
  getRecommendedOutputTokens
} from '../shared/budget';
import type {
  AsrPresetId,
  CustomPromptTemplate,
  ExtensionSettings,
  GenerateCustomTemplateResult,
  LocalWhisperDownloadProgress,
  LocalWhisperInspectResult,
  ModelProfile,
  ProviderPresetId,
  SummaryMode,
  TestConnectionResult,
  ThemePreference,
  UsageStats,
  WhisperMirrorMode,
  WhisperModelSpec
} from '../shared/types';
import './settings.css';

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatCompactNumber(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatDiskBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function getShortPresetName(label: string): string {
  const short = label.split(/[（(]/)[0]?.trim();
  return short || label;
}

function isDefaultPresetProfileName(name: string): boolean {
  const clean = name.trim();
  if (!clean) return true;
  if (
    clean.startsWith('默认配置') ||
    clean.startsWith('新配置') ||
    clean.startsWith('自定义模型配置') ||
    clean.startsWith('自定义配置')
  ) {
    return true;
  }
  return PROVIDER_PRESETS.some((p) => {
    if (clean === p.label) return true;
    const short = getShortPresetName(p.label);
    if (clean === short) return true;
    // 兼容历史简称（例如旧版「硅基流动」后来改为「硅基流动 · SiliconFlow」）
    return short
      .split('·')
      .map((part) => part.trim())
      .some((part) => part.length > 0 && clean === part);
  });
}

function isSpecSelectedModel(currentModel: string, spec: WhisperModelSpec): boolean {
  const norm = currentModel.trim().toLowerCase();
  if (!norm) return false;
  return spec.aliases.some((alias) => alias.toLowerCase() === norm);
}

function renderConnectionReport(result: TestConnectionResult): string {
  const checks = result.checks ?? [];
  const fixes = result.suggestedFixes ?? [];
  if (checks.length === 0 && fixes.length === 0) return '';
  const statusMark = result.ok ? '✓' : '×';
  return `<div class="connection-report ${result.ok ? 'ok' : 'failed'}" id="connection-report" role="status">
    <div class="connection-report-head">
      <strong><span class="connection-verdict-mark" aria-hidden="true">${statusMark}</span>${result.ok ? '连接体检通过' : '连接体检未通过'}</strong>
      <span class="field-hint">${result.ok ? `总耗时 ${result.latencyMs} ms` : '按顺序排查，通常最快能定位问题'}</span>
    </div>
    ${
      checks.length > 0
        ? `<ul class="connection-checks">
            ${checks
              .map((check) => {
                const mark = check.status === 'pass' ? '✓' : check.status === 'warn' ? '!' : '×';
                const statusLabel = check.status === 'pass' ? '通过' : check.status === 'warn' ? '提示' : '未通过';
                return `<li class="connection-check ${check.status}">
                  <span class="connection-check-mark" aria-hidden="true">${mark}</span>
                  <span class="connection-check-copy"><strong>${escapeAttr(check.label)}</strong><span>${escapeAttr(check.detail)}</span></span>
                  <span class="connection-check-status">${statusLabel}</span>
                </li>`;
              })
              .join('')}
          </ul>`
        : ''
    }
    ${
      fixes.length > 0
        ? `<div class="connection-fixes">
            <div class="connection-fixes-title">${result.ok ? '接下来' : '建议这样修复'}</div>
            <ol>${fixes.map((fix) => `<li>${escapeAttr(fix)}</li>`).join('')}</ol>
          </div>`
        : ''
    }
  </div>`;
}

export async function mountSettingsApp(
  container: HTMLElement,
  mode: 'popup' | 'options'
): Promise<void> {
  let settings: ExtensionSettings = await loadSettings();
  // 独立拷贝：syncFormToState 会就地修改 settings，基线必须保持为最后已知的已保存快照。
  let settingsBaseline: ExtensionSettings = normalizeSettings(settings);
  let stats: UsageStats = await loadUsageStats();
  let revealApiKey = false;
  let revealAsrKey = false;
  let testing = false;
  let connectionResult: TestConnectionResult | null = null;
  let testingAsr = false;
  let inspectingWhisper = false;
  let whisperInspect: LocalWhisperInspectResult | null = null;
  const whisperDownloads = new Map<WhisperModelSpec['id'], LocalWhisperDownloadProgress>();
  const whisperErrors = new Map<WhisperModelSpec['id'], string>();
  let banner: { type: 'success' | 'error'; text: string } | null = null;
  let prefsBanner: { type: 'success' | 'error'; text: string } | null = null;
  let asrBanner: { type: 'success' | 'error'; text: string } | null = null;
  let tplBanner: { type: 'success' | 'error'; text: string } | null = null;
  let tplBuilderOpen = false;
  let tplBuilderMode: 'ai' | 'manual' | 'edit' = 'ai';
  let tplEditingId: string | null = null;
  let tplDraftIdea = '';
  let tplDraftLabel = '';
  let tplDraftDesc = '';
  let tplDraftPrompt = '';
  let tplGenerating = false;
  let bannerTimer: number | null = null;
  let prefsBannerTimer: number | null = null;

  const updateDownloadProgressDom = (evt: LocalWhisperDownloadProgress) => {
    const item = container.querySelector<HTMLElement>(`[data-whisper-item="${evt.specId}"]`);
    if (!item) return;
    const fill = item.querySelector<HTMLElement>('.whisper-progress-fill');
    const pctEl = item.querySelector<HTMLElement>('.whisper-progress-pct');
    const fileEl = item.querySelector<HTMLElement>('.whisper-progress-file');
    const badge = item.querySelector<HTMLElement>('.whisper-state-badge');
    const pct = Math.max(0, Math.min(100, Math.round(evt.progress)));
    if (fill) fill.style.width = `${pct}%`;
    if (pctEl) {
      const sizeText =
        evt.totalBytes > 0
          ? `${formatDiskBytes(evt.loadedBytes)} / ${formatDiskBytes(evt.totalBytes)} (${pct}%)`
          : `${pct}%`;
      pctEl.textContent = sizeText;
    }
    if (fileEl && evt.currentFile) {
      fileEl.textContent = `正在下载 ${evt.currentFile}`;
    }
    if (badge) {
      badge.textContent = `正在下载 ${pct}%`;
    }
  };

  const inspectLocalWhisperModels = async (opts: { silent?: boolean } = {}) => {
    if (inspectingWhisper) return;
    inspectingWhisper = true;
    if (!opts.silent) {
      render();
    }

    try {
      const mod = await import('../shared/local-whisper');
      const result = await mod.inspectBrowserWhisperModels();
      whisperInspect = result;

      if (!opts.silent) {
        if (result.ok) {
          const installedCount = result.models.filter((m) => m.installed).length;
          const missingCount = result.models.length - installedCount;
          setAsrBanner(
            'success',
            `检测完成（${result.latencyMs}ms · ${result.deviceLabel}）：浏览器本地已缓存 ${installedCount} 个模型，未下载 ${missingCount} 个。`
          );
        } else {
          setAsrBanner('error', result.error || '检测浏览器本地模型缓存失败。');
        }
      }
    } catch (err) {
      if (!opts.silent) {
        setAsrBanner(
          'error',
          `检测本地模型失败：${err instanceof Error ? err.message : String(err)}`
        );
      }
    } finally {
      inspectingWhisper = false;
      render();
    }
  };

  const triggerDownloadWhisperModel = async (spec: WhisperModelSpec) => {
    if (whisperDownloads.has(spec.id)) return;
    syncFormToState();
    // 下载按钮本身是用户手势：先申请对应镜像/CDN 的主机权限，再开始网络请求。
    const access = await requestHostAccess(whisperAccessPatterns());
    if (!access.granted) {
      setAsrBanner('error', formatHostAccessError('下载本地 Whisper 模型', access));
      render();
      return;
    }
    whisperErrors.delete(spec.id);
    const mirrorMode: WhisperMirrorMode = settings.asr.whisperMirror || 'mirror';
    whisperDownloads.set(spec.id, {
      specId: spec.id,
      progress: 0,
      loadedBytes: 0,
      totalBytes: 0,
      currentFile: '连接下载源并准备权重文件…',
      status: 'downloading'
    });
    setAsrBanner(
      'success',
      `正在浏览器内直接下载 ${spec.name}（${spec.diskSize}，${mirrorMode === 'mirror' ? '国内镜像 hf-mirror.com' : 'HuggingFace 官方源'}），请保持当前页面打开…`
    );
    render();

    try {
      const mod = await import('../shared/local-whisper');
      const res = await mod.downloadBrowserWhisperModel(spec.id, mirrorMode, (evt) => {
        whisperDownloads.set(spec.id, evt);
        updateDownloadProgressDom(evt);
      });

      whisperDownloads.delete(spec.id);
      // 自动启用并切换选中刚补齐的模型，真正零多余步骤！
      settings.asr.enabled = true;
      settings.asr.presetId = 'local';
      settings.asr.baseUrl = 'browser://local-whisper';
      settings.asr.model = spec.repoId;
      await commitSettings();
      await inspectLocalWhisperModels({ silent: true });
      setAsrBanner(
        'success',
        `${spec.name} 已下载并永久缓存在本机浏览器中（运行引擎：${res.device === 'webgpu' ? 'WebGPU 显卡加速' : 'CPU WASM'} · ${res.dtype}），已自动设为当前转写模型！`
      );
      render();
    } catch (err) {
      whisperDownloads.delete(spec.id);
      const errMsg = err instanceof Error ? err.message : String(err);
      whisperErrors.set(spec.id, errMsg);
      setAsrBanner(
        'error',
        `下载 ${spec.name} 失败：${errMsg}（可尝试切换上方下载源为国内镜像或官方源后重试）`
      );
      render();
    }
  };

  const triggerDeleteWhisperModel = async (spec: WhisperModelSpec) => {
    if (whisperDownloads.has(spec.id)) return;
    try {
      const mod = await import('../shared/local-whisper');
      await mod.deleteBrowserWhisperModelCache(spec.id);
      await chrome.runtime
        .sendMessage({
          type: 'DISPOSE_LOCAL_WHISPER_PIPELINE',
          specId: spec.id
        })
        .catch(() => {});
      whisperErrors.delete(spec.id);
      await inspectLocalWhisperModels({ silent: true });
      setAsrBanner('success', `已清理 ${spec.name} 的浏览器本地缓存与常驻内存，磁盘空间已释放。`);
      render();
    } catch (err) {
      setAsrBanner(
        'error',
        `清理缓存失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const setAsrBanner = (type: 'success' | 'error', text: string) => {
    asrBanner = { type, text };
    const el = container.querySelector<HTMLElement>('#asr-status-banner');
    if (!el) return;
    el.className = `status-banner visible ${type}`;
    el.textContent = text;
  };

  const setBanner = (type: 'success' | 'error', text: string, autoHideMs?: number) => {
    banner = { type, text };
    if (bannerTimer !== null) {
      window.clearTimeout(bannerTimer);
      bannerTimer = null;
    }
    updateBannerDom();
    if (autoHideMs) {
      bannerTimer = window.setTimeout(() => {
        banner = null;
        updateBannerDom();
      }, autoHideMs);
    }
  };

  const setPrefsBanner = (type: 'success' | 'error', text: string, autoHideMs?: number) => {
    prefsBanner = { type, text };
    if (prefsBannerTimer !== null) {
      window.clearTimeout(prefsBannerTimer);
      prefsBannerTimer = null;
    }
    updateBannerDom();
    if (autoHideMs) {
      prefsBannerTimer = window.setTimeout(() => {
        prefsBanner = null;
        updateBannerDom();
      }, autoHideMs);
    }
  };

  const updateBannerDom = () => {
    const el = container.querySelector<HTMLElement>('#status-banner');
    if (el) {
      if (!banner) {
        el.className = 'status-banner';
        el.textContent = '';
      } else {
        el.className = `status-banner visible ${banner.type}`;
        el.textContent = banner.text;
      }
    }
    const prefsEl = container.querySelector<HTMLElement>('#prefs-status-banner');
    if (prefsEl) {
      if (!prefsBanner) {
        prefsEl.className = 'status-banner';
        prefsEl.textContent = '';
      } else {
        prefsEl.className = `status-banner visible ${prefsBanner.type}`;
        prefsEl.textContent = prefsBanner.text;
      }
    }
    const asrEl = container.querySelector<HTMLElement>('#asr-status-banner');
    if (asrEl) {
      if (!asrBanner) {
        asrEl.className = 'status-banner';
        asrEl.textContent = '';
      } else {
        asrEl.className = `status-banner visible ${asrBanner.type}`;
        asrEl.textContent = asrBanner.text;
      }
    }
  };

  const getCurrentProfile = (): ModelProfile => getActiveProfile(settings);

  const modelAccessPatterns = (): string[] =>
    permissionPatternsForUrls([getCurrentProfile().baseUrl]);

  const asrAccessPatterns = (): string[] => {
    if (settings.asr.presetId === 'local' || settings.asr.baseUrl.startsWith('browser://')) {
      return [];
    }
    return permissionPatternsForUrls([settings.asr.baseUrl]);
  };

  const whisperAccessPatterns = (): string[] =>
    whisperDownloadPatterns(settings.asr.whisperMirror || 'mirror');

  const syncFormToState = () => {
    const profile = getCurrentProfile();
    const nameInput = container.querySelector<HTMLInputElement>('#profile-name');
    const providerSelect = container.querySelector<HTMLSelectElement>('#provider-preset');
    const baseUrlInput = container.querySelector<HTMLInputElement>('#base-url');
    const apiKeyInput = container.querySelector<HTMLInputElement>('#api-key');
    const modelInput = container.querySelector<HTMLInputElement>('#model-name');
    const defaultModeGroupSelect = container.querySelector<HTMLSelectElement>('#default-mode-group');
    const defaultModeSelect = container.querySelector<HTMLSelectElement>('#default-mode');
    const defaultCustomPresetSelect = container.querySelector<HTMLSelectElement>('#default-custom-preset');
    const autoFallbackCheck = container.querySelector<HTMLInputElement>('#auto-fallback');

    if (nameInput) profile.name = nameInput.value.trim() || '未命名配置';
    if (providerSelect) profile.providerId = providerSelect.value as ProviderPresetId;
    if (baseUrlInput) profile.baseUrl = baseUrlInput.value.trim();
    if (apiKeyInput) profile.apiKey = apiKeyInput.value.trim();
    if (modelInput) profile.model = modelInput.value.trim();
    if (defaultModeGroupSelect) {
      settings.defaultModeGroup = normalizeSummaryModeGroup(defaultModeGroupSelect.value);
    }
    if (defaultModeSelect) {
      const candidate = defaultModeSelect.value as SummaryMode;
      settings.defaultMode = isSummaryModeInGroup(settings.defaultModeGroup, candidate)
        ? candidate
        : getDefaultSummaryModeForGroup(settings.defaultModeGroup);
    }
    if (defaultCustomPresetSelect) {
      settings.customPromptPresetId = normalizeCustomPromptPresetId(defaultCustomPresetSelect.value);
    }
    if (autoFallbackCheck) settings.autoFallbackWithoutSubtitle = autoFallbackCheck.checked;

    // Popup 快捷联动：选硅基流动时，一键同步复用同一个免费 Key 开通无字幕语音转写
    if (mode === 'popup') {
      const popupSyncAsr = container.querySelector<HTMLInputElement>('#popup-sync-free-asr');
      if (popupSyncAsr?.checked && profile.apiKey.trim() && profile.providerId === 'siliconflow') {
        const sf = getAsrPresetById('siliconflow');
        settings.asr = {
          enabled: true,
          presetId: 'siliconflow',
          baseUrl: sf.baseUrl,
          apiKey: profile.apiKey.trim(),
          model: sf.defaultModel,
          language: settings.asr.language || 'zh',
          enableVadTimestamps: true,
          whisperMirror: settings.asr.whisperMirror ?? 'mirror'
        };
      }
    }

    if (mode === 'options') {
      const tempInput = container.querySelector<HTMLInputElement>('#temperature');
      const maxTokensInput = container.querySelector<HTMLInputElement>('#max-tokens');
      const maxCharsInput = container.querySelector<HTMLInputElement>('#max-content-chars');
      const ideaInput = container.querySelector<HTMLTextAreaElement>('#tpl-idea-input');
      const tplNameInput = container.querySelector<HTMLInputElement>('#tpl-edit-name');
      const tplDescInput = container.querySelector<HTMLInputElement>('#tpl-edit-desc');
      const tplPromptInput = container.querySelector<HTMLTextAreaElement>('#tpl-edit-prompt');
      if (ideaInput) tplDraftIdea = ideaInput.value;
      if (tplNameInput) tplDraftLabel = tplNameInput.value;
      if (tplDescInput) tplDraftDesc = tplDescInput.value;
      if (tplPromptInput) tplDraftPrompt = tplPromptInput.value;
      const themeSelect = container.querySelector<HTMLSelectElement>('#theme-pref');
      const markersCheck = container.querySelector<HTMLInputElement>('#enable-markers');
      const sponsorCheck = container.querySelector<HTMLInputElement>('#detect-sponsor');
      const sponsorSkipCheck = container.querySelector<HTMLInputElement>('#enable-sponsor-skip');
      const commentCrossCheck = container.querySelector<HTMLInputElement>('#enable-comment-crosscheck');
      const browsePreviewCheck = container.querySelector<HTMLInputElement>('#enable-browse-preview');
      const floatingChatCheck = container.querySelector<HTMLInputElement>('#enable-floating-chat');
      const floatingChatOpacityInput = container.querySelector<HTMLInputElement>('#floating-chat-opacity');
      const floatingChatAutoPauseCheck = container.querySelector<HTMLInputElement>('#floating-chat-auto-pause');
      const visualEvidenceCheck = container.querySelector<HTMLInputElement>('#enable-visual-evidence');
      const continuationModeSelect = container.querySelector<HTMLSelectElement>('#continuation-mode');
      const maxContinuationsSelect = container.querySelector<HTMLSelectElement>('#max-continuations');

      const asrEnabled = container.querySelector<HTMLInputElement>('#asr-enabled');
      const asrPreset = container.querySelector<HTMLSelectElement>('#asr-preset');
      const asrBaseUrl = container.querySelector<HTMLInputElement>('#asr-base-url');
      const asrApiKey = container.querySelector<HTMLInputElement>('#asr-api-key');
      const asrModel = container.querySelector<HTMLInputElement | HTMLSelectElement>('#asr-model');
      const asrLang = container.querySelector<HTMLInputElement>('#asr-lang');
      const asrVad = container.querySelector<HTMLInputElement>('#asr-vad');
      const whisperMirrorSelect = container.querySelector<HTMLSelectElement>('#whisper-mirror-select');

      if (tempInput) {
        const parsedTemp = Number(tempInput.value);
        if (tempInput.value.trim() !== '' && Number.isFinite(parsedTemp)) {
          profile.temperature = parsedTemp;
        }
      }
      if (maxTokensInput) {
        const parsedTokens = Number(maxTokensInput.value);
        if (maxTokensInput.value.trim() !== '' && Number.isFinite(parsedTokens)) {
          profile.maxTokens = parsedTokens;
        }
      }
      if (maxCharsInput) {
        const parsedChars = Number(maxCharsInput.value);
        if (maxCharsInput.value.trim() !== '' && Number.isFinite(parsedChars)) {
          settings.maxContentChars = parsedChars;
        }
      }
      if (themeSelect) settings.theme = themeSelect.value as ThemePreference;
      if (markersCheck) settings.enableProgressMarkers = markersCheck.checked;
      if (sponsorCheck) settings.detectSponsorSegments = sponsorCheck.checked;
      if (sponsorSkipCheck) settings.enableSponsorSkipPrompt = sponsorSkipCheck.checked;
      if (commentCrossCheck) settings.enableCommentCrossCheck = commentCrossCheck.checked;
      if (browsePreviewCheck) settings.enableBrowsePreview = browsePreviewCheck.checked;
      if (floatingChatCheck) settings.enableFloatingChat = floatingChatCheck.checked;
      if (floatingChatOpacityInput) {
        const parsedPct = Number(floatingChatOpacityInput.value);
        if (floatingChatOpacityInput.value.trim() !== '' && Number.isFinite(parsedPct)) {
          settings.floatingChatIdleOpacity = Math.max(0.1, Math.min(1, Math.round(parsedPct) / 100));
        }
      }
      if (floatingChatAutoPauseCheck) settings.floatingChatAutoPause = floatingChatAutoPauseCheck.checked;
      if (visualEvidenceCheck) settings.enableVisualEvidence = visualEvidenceCheck.checked;
      if (continuationModeSelect) {
        settings.continuationMode = continuationModeSelect.value === 'auto' ? 'auto' : 'off';
      }
      if (maxContinuationsSelect) {
        const parsed = Number(maxContinuationsSelect.value);
        if (Number.isFinite(parsed)) settings.maxContinuations = parsed;
      }

      if (asrEnabled) settings.asr.enabled = asrEnabled.checked;
      if (asrPreset) settings.asr.presetId = asrPreset.value as AsrPresetId;
      if (asrBaseUrl) settings.asr.baseUrl = asrBaseUrl.value.trim();
      if (asrApiKey) settings.asr.apiKey = asrApiKey.value.trim();
      if (asrModel) settings.asr.model = asrModel.value.trim();
      if (asrLang) settings.asr.language = asrLang.value.trim();
      if (asrVad) settings.asr.enableVadTimestamps = asrVad.checked;
      if (whisperMirrorSelect) {
        settings.asr.whisperMirror = whisperMirrorSelect.value === 'official' ? 'official' : 'mirror';
      }
    }
  };

  const commitSettings = async (): Promise<ExtensionSettings> => {
    const patch = getDirtySettingsPatch(settingsBaseline, settings);
    if (Object.keys(patch).length === 0) return settings;
    try {
      // 只提交相对基线的脏字段；background 将 patch 与最新存档合并。
      const saved = await patchSettings(patch);
      settings = saved;
      settingsBaseline = normalizeSettings(saved);
      return saved;
    } catch (err) {
      throw new Error(`保存设置失败：${errorText(err, '请稍后重试。')}`);
    }
  };

  const discardUnsavedSettings = () => {
    settings = normalizeSettings(settingsBaseline);
  };

  const persistCurrent = async (
    successTip?: string,
    target: 'main' | 'prefs' = 'main'
  ): Promise<boolean> => {
    syncFormToState();
    const show = target === 'prefs' ? setPrefsBanner : setBanner;
    try {
      await commitSettings();
      if (successTip) {
        show('success', successTip, 3200);
      }
      return true;
    } catch (err) {
      show('error', errorText(err, '保存设置失败，请稍后重试。'), 8000);
      return false;
    }
  };

  const render = () => {
    const profile = getCurrentProfile();
    const preset = getPresetById(profile.providerId);
    const asrPreset = getAsrPresetById(settings.asr.presetId);
    const localMode = isLocalEndpoint(profile.baseUrl) || !preset.requiresApiKey;
    const isBrowserWhisperMode = settings.asr.presetId === 'local';
    const asrLocalEndpoint = isLocalEndpoint(settings.asr.baseUrl);
    const supportsOneKeyFreeAsr = profile.providerId === 'siliconflow';
    const budgetTier = getOutputBudgetTier(profile.maxTokens);
    const budgetGuidance = getBudgetGuidance(settings, profile.maxTokens);
    const showOnboarding = !settings.onboardingCompleted;
    const asrAlreadySynced =
      settings.asr.enabled &&
      settings.asr.presetId === profile.providerId &&
      Boolean(settings.asr.apiKey.trim());
    const defaultModeSummary = formatDefaultModeSummary(
      settings.defaultModeGroup,
      settings.defaultMode,
      settings.customPromptPresetId,
      settings.customTemplates
    );
    const isInitialDefaultMode =
      settings.defaultModeGroup === 'browse' && settings.defaultMode === 'standard';
    const iconUrl = chrome.runtime.getURL('icons/icon48.png');

    container.innerHTML = `
      <div class="app-shell">
        <header class="topbar">
          <div class="brand-group">
            <img class="brand-logo" src="${iconUrl}" alt="logo" />
            <div>
              <h1 class="brand-title">Bili AI 总结助手</h1>
              <p class="brand-sub">${mode === 'popup' ? '快速配置 AI 模型与默认总结行为' : '模型方案、语音转写（ASR）、提示词模板与用量统计'}</p>
            </div>
          </div>
          ${
            mode === 'popup'
              ? '<button type="button" id="open-options-btn" class="btn btn-sm">完整设置</button>'
              : `<div class="topbar-right">
                  <button type="button" id="jump-default-mode-btn" class="topbar-mode-pill" title="点击快速定位到默认打开模式设置">
                    <span class="topbar-mode-label">默认模式</span>
                    <strong>${escapeAttr(defaultModeSummary)}</strong>
                    <span aria-hidden="true">▾</span>
                  </button>
                  <span class="field-hint">所有配置与历史仅存储在你的本机 Edge 浏览器中</span>
                </div>`
          }
        </header>

        <main class="content-body">
          ${
            showOnboarding && mode === 'options'
              ? `<section class="card setup-wizard" id="setup-wizard">
                  <div class="card-header">
                    <div>
                      <h2 class="card-title">首次配置向导</h2>
                      <p class="card-desc">约 1 分钟完成：只要接口能正常对话，总结功能就能用。完成后向导会自动收起。</p>
                    </div>
                    <span class="wizard-badge">3 步上手</span>
                  </div>
                  <ol class="wizard-steps">
                    <li>
                      <span class="wizard-num">1</span>
                      <div><strong>选一个服务商</strong><p>在下方「服务商预设」选择你常用的方案，会自动填入 Base URL 和推荐模型；也可以使用自己的 OpenAI 兼容接口。</p></div>
                    </li>
                    <li>
                      <span class="wizard-num">2</span>
                      <div><strong>填入 API Key 并核对模型</strong><p>从服务商控制台复制 Key；模型 ID 要与账户实际可用的模型一致。本地模型（如 Ollama）可不填 Key。</p></div>
                    </li>
                    <li>
                      <span class="wizard-num">3</span>
                      <div><strong>测试连接，看见通过就完成</strong><p>点下方「测试连接」会依次检查配置、网络、鉴权与模型回复；通过后自动保存配置并收起本向导。失败时下方会给出排查建议。</p></div>
                    </li>
                  </ol>
                  <div class="wizard-actions">
                    <span class="field-hint">先手动保存也可以；之后可随时回到设置页调整。</span>
                    <button type="button" id="dismiss-wizard-btn" class="btn btn-sm">已有配置，跳过引导</button>
                  </div>
                </section>`
              : ''
          }
          ${
            showOnboarding && mode === 'popup'
              ? `<section class="card setup-callout" id="setup-callout">
                  <div>
                    <strong>第一次使用？</strong>
                    <p class="card-desc">跟着 3 步向导填好接口、测通并自动保存；本地模型也支持。</p>
                  </div>
                  <button type="button" id="open-wizard-btn" class="btn btn-sm btn-primary">打开配置向导</button>
                </section>`
              : ''
          }
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">文字总结模型配置</h2>
                ${mode === 'options' ? '<p class="card-desc">支持所有 OpenAI 兼容协议，默认空白由你自由填写任意快速模型（也可在下方「服务商预设」中按需选用模板）。</p>' : ''}
              </div>
            </div>

            <div class="profile-bar">
              <select id="profile-select" aria-label="选择配置方案">
                ${settings.profiles
                  .map(
                    (p) =>
                      `<option value="${escapeAttr(p.id)}" ${p.id === profile.id ? 'selected' : ''}>${escapeAttr(p.name)} (${escapeAttr(p.model || '未填模型')})</option>`
                  )
                  .join('')}
              </select>
              <button type="button" id="add-profile-btn" class="btn btn-sm">+ 新增</button>
              <button type="button" id="reset-profile-btn" class="btn btn-sm" title="清空当前方案的接口地址、Key 与模型，方便重新填写">清空</button>
              ${
                settings.profiles.length > 1
                  ? '<button type="button" id="delete-profile-btn" class="btn btn-sm btn-danger-ghost">删除</button>'
                  : ''
              }
            </div>

            <div class="field-grid ${mode === 'options' ? 'field-grid-2' : ''}">
              <div class="field">
                <label class="field-label" for="provider-preset">服务商预设（可选快速填入）</label>
                <select id="provider-preset">
                  ${PROVIDER_PRESETS.map(
                    (p) =>
                      `<option value="${p.id}" ${p.id === profile.providerId ? 'selected' : ''}>${escapeAttr(p.label)}</option>`
                  ).join('')}
                </select>
                <p class="field-hint">${escapeAttr(preset.docHint)}</p>
              </div>

              <div class="field">
                <label class="field-label" for="profile-name">方案名称</label>
                <input id="profile-name" type="text" value="${escapeAttr(profile.name)}" placeholder="例如：DeepSeek 主力" />
              </div>
            </div>

            <div class="field-grid">
              <div class="field">
                <label class="field-label" for="base-url">
                  <span>API Base URL</span>
                  <span class="field-hint">自动补全 /chat/completions</span>
                </label>
                <input id="base-url" type="url" value="${escapeAttr(profile.baseUrl)}" placeholder="https://api.deepseek.com/v1" />
              </div>

              <div class="field">
                <label class="field-label" for="api-key">
                  <span>API Key</span>
                  ${
                    preset.applyUrl
                      ? `<a class="apply-link" href="${escapeAttr(preset.applyUrl)}" target="_blank" rel="noopener noreferrer">${preset.freeTag ? '免费获取 API Key ↗' : '获取 API Key ↗'}</a>`
                      : `<span class="field-hint">${localMode ? '本地模型可留空' : '仅存储于本地浏览器'}</span>`
                  }
                </label>
                <div class="input-with-btn">
                  <input id="api-key" type="${revealApiKey ? 'text' : 'password'}" value="${escapeAttr(profile.apiKey)}" placeholder="${localMode ? '可选（Ollama 无需填写）' : 'sk-...'}" autocomplete="off" />
                  <button type="button" id="toggle-key-btn" class="btn btn-sm">${revealApiKey ? '隐藏' : '显示'}</button>
                </div>
              </div>

              <div class="field">
                <label class="field-label" for="model-name">模型名称（Model）</label>
                <input id="model-name" type="text" value="${escapeAttr(profile.model)}" placeholder="例如：deepseek-chat / gpt-4o-mini" />
                ${
                  preset.suggestedModels.length > 0
                    ? `<div class="chips-row">
                        ${preset.suggestedModels
                          .map((m) => {
                            const hint = preset.suggestedModelHints?.[m];
                            return `<button type="button" class="chip model-chip" data-model="${escapeAttr(m)}">${escapeAttr(m)}${hint ? ` <span class="chip-hint">(${escapeAttr(hint)})</span>` : ''}</button>`;
                          })
                          .join('')}
                      </div>`
                    : ''
                }
              </div>
            </div>

            ${
              mode === 'options'
                ? `<div class="field-grid field-grid-2">
                    <div class="field">
                      <label class="field-label" for="temperature">Temperature（随机度 0 ~ 2）</label>
                      <input id="temperature" type="number" step="0.1" min="0" max="2" value="${profile.temperature}" />
                    </div>
                    <div class="field">
                      <label class="field-label" for="max-tokens">
                        <span>单次回复最大输出 Token 数</span>
                        <span class="field-hint">当前预算档位：${budgetTier.label}</span>
                      </label>
                      <input id="max-tokens" type="number" step="128" min="256" max="32768" value="${profile.maxTokens}" aria-describedby="budget-guidance" />
                    </div>
                  </div>
                  <div class="budget-panel" id="budget-panel">
                    <div class="budget-head">
                      <strong>输出预算怎么填？</strong>
                      <span class="field-hint">这里限制的是「单次回答长度」，不是字幕提交字数。</span>
                    </div>
                    <div class="budget-apply-row">
                      <label for="budget-preset-select" class="field-label">按总结模式套用推荐值</label>
                      <select id="budget-preset-select">
                        ${(Object.keys(OUTPUT_BUDGET_RECOMMENDATIONS) as SummaryMode[])
                          .map((modeId) => {
                            const rec = OUTPUT_BUDGET_RECOMMENDATIONS[modeId];
                            const tokens = getRecommendedOutputTokens(modeId, settings.customPromptPresetId);
                            return `<option value="${tokens}" title="${escapeAttr(rec.reason)}" ${tokens === budgetGuidance.recommended ? 'selected' : ''}>${escapeAttr(rec.label)} · ${tokens} tokens</option>`;
                          })
                          .join('')}
                      </select>
                      <button type="button" id="apply-budget-btn" class="btn btn-sm">填入推荐值</button>
                    </div>
                    <p id="budget-guidance" class="budget-guidance ${budgetGuidance.belowRecommended ? 'warn' : ''}">${escapeAttr(budgetGuidance.text)}</p>
                    <p class="field-hint">例如标准总结建议 3072、学习标准模式建议 6144；低于推荐值时更容易触发续写或截断提示，但实际质量仍取决于所选模型。</p>
                  </div>`
                : ''
            }

            ${
              mode === 'popup' && supportsOneKeyFreeAsr
                ? `<label class="inline-check" style="padding: 2px 0;">
                    <input type="checkbox" id="popup-sync-free-asr" ${asrAlreadySynced || !settings.asr.enabled ? 'checked' : ''} />
                    <span>保存时同时用此 Key 免费开启无字幕语音转写（SenseVoiceSmall 永久免费 + 本地精确跳秒）</span>
                  </label>`
                : ''
            }

            <div id="status-banner" class="status-banner"></div>
            ${connectionResult ? renderConnectionReport(connectionResult) : ''}

            <div class="actions-row">
              <button type="button" id="test-btn" class="btn" ${testing ? 'disabled' : ''}>
                ${testing ? '正在测试…' : '测试连接'}
              </button>
              <div class="actions-right">
                <button type="button" id="save-btn" class="btn btn-primary">保存配置</button>
              </div>
            </div>
          </section>

          <section class="card" id="default-mode-card">
            <div class="card-header">
              <div>
                <h2 class="card-title">总结行为偏好 · 默认打开模式</h2>
                <p class="card-desc">初始默认保持为「正常刷视频模式 · 标准总结」，你可随时自定义每次打开总结时的默认场景与模式。</p>
              </div>
              ${
                isInitialDefaultMode
                  ? '<span class="default-mode-origin-tag">当前为初始默认</span>'
                  : '<button type="button" id="reset-default-mode-btn" class="btn btn-sm">恢复初始默认</button>'
              }
            </div>

            <div class="default-mode-panel">
              <div class="default-mode-status-row">
                <span class="default-mode-pill">当前默认：<strong>${escapeAttr(defaultModeSummary)}</strong></span>
                <span class="field-hint">修改后自动保存并同步到已打开的 B 站标签页</span>
              </div>

              <div class="default-group-cards" role="group" aria-label="快速切换默认使用场景">
                ${SUMMARY_MODE_GROUP_OPTIONS.map((group) => {
                  const active = group.id === settings.defaultModeGroup;
                  const tagText = group.id === 'browse' ? '初始默认' : '课程总结';
                  return `<button type="button" class="default-group-card ${active ? 'active' : ''}" data-default-group="${group.id}" aria-pressed="${String(active)}">
                    <span class="default-group-card-head">
                      <strong>${escapeAttr(group.label)}</strong>
                      <span class="default-group-tag ${group.id === 'browse' ? 'is-origin' : 'is-study'}">${tagText}</span>
                    </span>
                    <span class="default-group-card-desc">${escapeAttr(group.shortDesc)}</span>
                  </button>`;
                }).join('')}
              </div>

              <div class="field-grid ${mode === 'options' ? 'field-grid-2' : ''}">
                <div class="field">
                  <label class="field-label" for="default-mode-group">默认使用场景</label>
                  <select id="default-mode-group">
                    ${SUMMARY_MODE_GROUP_OPTIONS.map(
                      (group) =>
                        `<option value="${group.id}" ${group.id === settings.defaultModeGroup ? 'selected' : ''}>${escapeAttr(group.label)}${group.id === 'browse' ? '（初始默认）' : ''}</option>`
                    ).join('')}
                  </select>
                  <p class="field-hint">${escapeAttr(getSummaryModeGroupOption(settings.defaultModeGroup).shortDesc)}</p>
                </div>

                <div class="field">
                  <label class="field-label" for="default-mode">该场景的默认模式</label>
                  <select id="default-mode">
                    ${getSummaryModeOptionsForGroup(settings.defaultModeGroup).map(
                      (opt) =>
                        `<option value="${opt.id}" ${opt.id === settings.defaultMode ? 'selected' : ''}>${escapeAttr(opt.label)} — ${escapeAttr(opt.shortDesc)}</option>`
                    ).join('')}
                  </select>
                  <p class="field-hint">切换使用场景时，会先回到该场景的推荐默认模式；正在阅读已有总结的标签页会在切到下个视频时生效。</p>
                </div>

                ${
                  settings.defaultMode === 'custom'
                    ? `<div class="field">
                        <label class="field-label" for="default-custom-preset">默认自定义模板</label>
                        ${
                          settings.customTemplates.length > 0
                            ? `<select id="default-custom-preset">
                                ${settings.customTemplates
                                  .map(
                                    (tpl) =>
                                      `<option value="${escapeAttr(tpl.id)}" ${tpl.id === settings.customPromptPresetId ? 'selected' : ''}>${escapeAttr(tpl.label)} — ${escapeAttr(tpl.shortDesc)}</option>`
                                  )
                                  .join('')}
                              </select>`
                            : `<p class="field-hint">还没有创建自定义模板。<button type="button" id="jump-custom-templates-btn" class="inline-link-btn">去下方制作模板</button></p>`
                        }
                      </div>`
                    : ''
                }

                ${
                  mode === 'options'
                    ? `<div class="field">
                        <label class="field-label" for="theme-pref">抽屉面板外观</label>
                        <select id="theme-pref">
                          <option value="auto" ${settings.theme === 'auto' ? 'selected' : ''}>自动跟随 B 站 / 系统主题</option>
                          <option value="light" ${settings.theme === 'light' ? 'selected' : ''}>始终浅色</option>
                          <option value="dark" ${settings.theme === 'dark' ? 'selected' : ''}>始终深色</option>
                        </select>
                      </div>`
                    : ''
                }
              </div>

              ${
                mode === 'options'
                  ? `<div class="mode-compare-wrap">
                      <div class="mode-compare-head">模式功能对比</div>
                      <table class="mode-compare-table" id="default-mode-compare-table">
                        <thead>
                          <tr>
                            <th scope="col">使用场景</th>
                            <th scope="col">分支模式</th>
                            <th scope="col">具体功能说明</th>
                            <th scope="col">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          ${SUMMARY_MODE_GROUP_OPTIONS.map((group) =>
                            group.modes
                              .map((opt, idx) => {
                                const isDefault =
                                  group.id === settings.defaultModeGroup &&
                                  opt.id === settings.defaultMode;
                                return `<tr class="${isDefault ? 'is-default' : ''}">
                                  ${
                                    idx === 0
                                      ? `<th scope="rowgroup" rowspan="${group.modes.length}" class="mode-compare-group-cell is-${group.id}">${escapeAttr(group.label)}</th>`
                                      : ''
                                  }
                                  <td class="mode-compare-name">${escapeAttr(opt.label)}</td>
                                  <td class="mode-compare-desc">${escapeAttr(opt.shortDesc)}</td>
                                  <td class="mode-compare-action">
                                    ${
                                      isDefault
                                        ? '<span class="mode-compare-badge">当前默认</span>'
                                        : `<button type="button" class="btn btn-sm mode-compare-set-btn" data-compare-group="${group.id}" data-compare-mode="${opt.id}">设为默认</button>`
                                    }
                                  </td>
                                </tr>`;
                              })
                              .join('')
                          ).join('')}
                        </tbody>
                      </table>
                    </div>`
                  : ''
              }

              <div id="prefs-status-banner" class="status-banner"></div>
            </div>

            <div class="toggle-row">
              <div class="toggle-text">
                <span class="toggle-title">无字幕时自动降级总结</span>
                <span class="toggle-sub">关闭时将在抽屉中提示，由你手动决定降级热评或启用语音转写</span>
              </div>
              <input id="auto-fallback" class="switch" type="checkbox" ${settings.autoFallbackWithoutSubtitle ? 'checked' : ''} />
            </div>

            ${
              mode === 'options'
                ? `<div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">播放器进度条章节打点</span>
                      <span class="toggle-sub">总结完成后自动在 B 站播放器进度条上标注关键章节圆点，悬停预览、点击直跳</span>
                    </div>
                    <input id="enable-markers" class="switch" type="checkbox" ${settings.enableProgressMarkers ? 'checked' : ''} />
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">自动识别视频恰饭 / 广告片段</span>
                      <span class="toggle-sub">开启后 AI 会顺带标出商业推广区间，并在进度条上以橙色区段显示</span>
                    </div>
                    <input id="detect-sponsor" class="switch" type="checkbox" ${settings.detectSponsorSegments ? 'checked' : ''} />
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">恰饭区间弹出手动跳过浮窗</span>
                      <span class="toggle-sub">播放进入推广区间时在画面右下角浮出「跳过推广」按钮（不自动跳过，3 秒未点自动消失；跳过后 3 秒内可点击撤销）</span>
                    </div>
                    <input id="enable-sponsor-skip" class="switch" type="checkbox" ${settings.enableSponsorSkipPrompt ? 'checked' : ''} />
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">评论区「课代表 & 勘误辟谣」交叉核验</span>
                      <span class="toggle-sub">总结有字幕的视频时一并拉取高赞热评与置顶区，自动提炼网友勘误、避坑提醒与资源链接</span>
                    </div>
                    <input id="enable-comment-crosscheck" class="switch" type="checkbox" ${settings.enableCommentCrossCheck ? 'checked' : ''} />
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">播放页外增强（防标题党速览 & 收藏夹批量清库存）</span>
                      <span class="toggle-sub">在 B 站首页/搜索/推荐卡片悬停显示「AI省流」图标，并在稍后再看/收藏夹页提供批量清库存日报</span>
                    </div>
                    <input id="enable-browse-preview" class="switch" type="checkbox" ${settings.enableBrowsePreview ? 'checked' : ''} />
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">独立提问悬浮窗（支持全屏置顶提问）</span>
                      <span class="toggle-sub">在视频页右下角常驻极简「提问」悬浮球，原生全屏模式下仍可点击提问、截当前画面并拖动记忆位置（快捷键 Alt + Q）；开启后隐藏抽屉底部重复输入框，对话仍同步显示在抽屉正文；关闭可退回经典抽屉底栏</span>
                    </div>
                    <input id="enable-floating-chat" class="switch" type="checkbox" ${settings.enableFloatingChat ? 'checked' : ''} />
                  </div>

                  <div class="floating-chat-subsettings" ${settings.enableFloatingChat ? '' : 'hidden'}>
                    <div class="field">
                      <label class="field-label" for="floating-chat-opacity">
                        <span>悬浮窗空闲不透明度（平时未点击时）</span>
                        <span class="fc-opacity-preview-wrap">
                          <span id="floating-chat-opacity-val" class="field-hint" style="font-variant-numeric: tabular-nums; font-weight: 700;">${Math.round(settings.floatingChatIdleOpacity * 100)}%</span>
                          <span id="floating-chat-opacity-preview" class="fc-opacity-preview-pill" style="opacity: ${settings.floatingChatIdleOpacity};">提问</span>
                        </span>
                      </label>
                      <div class="fc-range-row">
                        <span class="field-hint">更透明 10%</span>
                        <input id="floating-chat-opacity" class="fc-range-input" type="range" min="10" max="100" step="5" value="${Math.round(settings.floatingChatIdleOpacity * 100)}" />
                        <span class="field-hint">更实心 100%</span>
                      </div>
                    </div>

                    <div class="toggle-row" style="border-bottom: none; padding-bottom: 0;">
                      <div class="toggle-text">
                        <span class="toggle-title">提问时自动暂停视频</span>
                        <span class="toggle-sub">展开悬浮窗、聚焦输入框或开始输入追问时，若视频正在播放则自动暂停；发送提问或收起浮窗后自动恢复播放</span>
                      </div>
                      <input id="floating-chat-auto-pause" class="switch" type="checkbox" ${settings.floatingChatAutoPause ? 'checked' : ''} />
                    </div>
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">长回答被截断时自动续写</span>
                      <span class="toggle-sub">模型达到单次输出上限后，从断点接着写并自动去重；仍以截断提示为准，不会把未完成内容说成完整。关闭后只保留截断提示。</span>
                    </div>
                    <select id="continuation-mode" aria-label="自动续写模式" style="width: auto; min-width: 132px;">
                      <option value="off" ${settings.continuationMode === 'off' ? 'selected' : ''}>关闭</option>
                      <option value="auto" ${settings.continuationMode === 'auto' ? 'selected' : ''}>自动续写</option>
                    </select>
                  </div>
                  <div class="field-grid field-grid-2 continuation-limit-row">
                    <div class="field">
                      <label class="field-label" for="max-continuations">最多自动续写次数</label>
                      <select id="max-continuations">
                        ${Array.from({ length: MAX_CONTINUATION_LIMIT }, (_, i) => i + 1)
                          .map((n) => `<option value="${n}" ${settings.maxContinuations === n ? 'selected' : ''}>${n} 次</option>`)
                          .join('')}
                      </select>
                    </div>
                    <div class="field">
                      <span class="field-label">推荐做法</span>
                      <span class="field-hint">学习标准模式 / 深度总结：先套用 6144 / 4096 的推荐预算，再留 2 次自动续写兜底；省流等短总结 1 次即可。续写会增加请求次数和 Token 消耗。</span>
                    </div>
                  </div>

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">课堂笔记 / 学习类总结：关键帧画面文字证据（本地 OCR）</span>
                      <span class="toggle-sub">开启后按视频时间均匀抽最多 6 帧，在本机离线识别 PPT / 板书上的文字，与字幕、评论做字面旁证；不上传图片，仅少量 OCR 文本进入 AI 提示词。OCR 可能误识别，会明确标为线索而非已确认事实。</span>
                    </div>
                    <input id="enable-visual-evidence" class="switch" type="checkbox" ${settings.enableVisualEvidence ? 'checked' : ''} />
                  </div>

                  <div class="field">
                    <label class="field-label" for="max-content-chars">
                      <span>字幕最大提交字符数</span>
                      <span class="field-hint">超出时按全片时间轴均匀采样压缩（推荐 24000 ~ 48000）</span>
                    </label>
                    <input id="max-content-chars" type="number" step="2000" min="4000" max="120000" value="${settings.maxContentChars}" />
                  </div>`
                : ''
            }
          </section>

          ${
            mode === 'options'
              ? `<section class="card">
                  <div class="card-header">
                    <div>
                      <h2 class="card-title">无字幕语音转文字（ASR · 支持全免费方案）</h2>
                      <p class="card-desc">当视频没有 B 站字幕时，自动拉取低码率音频流转写为带时间戳字幕再总结。</p>
                    </div>
                    <input id="asr-enabled" class="switch" type="checkbox" ${settings.asr.enabled ? 'checked' : ''} />
                  </div>

                  <div class="asr-compare-section">
                    <div class="asr-compare-header">
                      <span class="free-picks-title">推荐语音转写模型优缺点对比（点击卡片一键切换）</span>
                      <span class="field-hint">硅基流动两款均为免费模型：SenseVoice 主打多语种极速，TeleSpeech 主打中文抗噪/方言</span>
                    </div>
                    <div class="asr-compare-grid">
                      ${ASR_RECOMMENDATIONS.map((rec) => {
                        const isRecActive =
                          rec.presetId === 'local'
                            ? settings.asr.presetId === 'local'
                            : rec.presetId === 'openai'
                              ? settings.asr.presetId === 'openai'
                              : settings.asr.presetId === rec.presetId &&
                                settings.asr.model.trim() === rec.model;
                        const isPaid = rec.presetId === 'openai';
                        return `<div class="asr-compare-card ${isRecActive ? 'active' : ''}">
                          <div class="asr-card-top">
                            <div>
                              <div class="asr-card-title">${escapeAttr(rec.title)}</div>
                              <div class="asr-card-vendor">${escapeAttr(rec.vendor)}</div>
                            </div>
                            <span class="meta-pill ${isPaid ? '' : 'free'}">${escapeAttr(rec.badge)}</span>
                          </div>
                          <div class="asr-meta-tags">
                            <span class="meta-pill">${escapeAttr(rec.costTag)}</span>
                            <span class="meta-pill">${escapeAttr(rec.networkTag)}</span>
                            <span class="meta-pill accent">${escapeAttr(rec.timestampMode)}</span>
                          </div>
                          <div class="pros-cons-box">
                            <ul class="pc-list">
                              ${rec.pros
                                .map(
                                  (p) =>
                                    `<li class="pc-item"><span class="pc-tag pro">优</span><span>${escapeAttr(p)}</span></li>`
                                )
                                .join('')}
                              ${rec.cons
                                .map(
                                  (c) =>
                                    `<li class="pc-item"><span class="pc-tag con">缺</span><span>${escapeAttr(c)}</span></li>`
                                )
                                .join('')}
                            </ul>
                          </div>
                          <div class="asr-best-for"><strong>适用：</strong>${escapeAttr(rec.bestFor)}</div>
                          <div class="asr-card-footer">
                            <span class="asr-model-code" title="${escapeAttr(rec.model)}">${escapeAttr(rec.model)}</span>
                            <button type="button" class="btn btn-sm ${isRecActive ? 'btn-primary' : ''}" data-free-asr="${rec.presetId}" data-free-asr-model="${escapeAttr(rec.model)}">
                              ${isRecActive ? '当前已选' : '选用此方案'}
                            </button>
                          </div>
                        </div>`;
                      }).join('')}
                    </div>
                  </div>

                  ${
                    isBrowserWhisperMode
                      ? (() => {
                          const stateMap = new Map(
                            (whisperInspect?.models ?? []).map((m) => [m.specId, m])
                          );
                          const installedCount = whisperInspect?.ok
                            ? whisperInspect.models.filter((m) => m.installed).length
                            : 0;
                          const missingCount = LOCAL_WHISPER_MODELS.length - installedCount;
                          const mirrorMode: WhisperMirrorMode = settings.asr.whisperMirror || 'mirror';
                          return `<div class="whisper-manager" id="local-whisper-manager">
                            <div class="whisper-manager-head">
                              <div>
                                <h3 class="whisper-manager-title">浏览器内 Whisper 模型管家（免脚本 · 模型按需下载）</h3>
                                <p class="whisper-manager-sub">模型在 Edge 浏览器安全沙箱内运行，无需安装 Python 或运行外部脚本。模型权重不随扩展预装，首次使用需在下方下载，缓存完成后可断网离线转写。</p>
                              </div>
                              <button type="button" id="inspect-whisper-btn" class="btn btn-primary btn-sm" ${inspectingWhisper ? 'disabled' : ''}>
                                ${inspectingWhisper ? '正在检测…' : '检测本地 Whisper 模型'}
                              </button>
                            </div>

                            ${
                              whisperInspect
                                ? whisperInspect.ok
                                  ? `<div class="whisper-status-box ok">
                                      <div>
                                        <strong>浏览器内推理引擎已加载</strong>（耗时 ${whisperInspect.latencyMs}ms · 推理硬件：<strong>${escapeAttr(whisperInspect.deviceLabel)}</strong> · 已缓存 <strong>${installedCount} / ${LOCAL_WHISPER_MODELS.length}</strong> 个模型，未下载 ${missingCount} 个${installedCount === 0 ? '，请先下载模型权重' : ''}）
                                      </div>
                                      ${
                                        whisperInspect.storageUsedBytes
                                          ? `<div style="font-size:11px;opacity:0.9;">当前扩展浏览器缓存占用：${formatDiskBytes(whisperInspect.storageUsedBytes)}${installedCount === 0 ? ' · 请在下方任选一档模型点击「下载补齐」即可离线使用' : ''}</div>`
                                          : ''
                                      }
                                    </div>`
                                  : `<div class="whisper-status-box warn">
                                      <div>${escapeAttr(whisperInspect.error || '浏览器本地模型缓存检测异常。')}</div>
                                    </div>`
                                : `<div class="whisper-status-box">
                                    点击右上角 <strong>「检测本地 Whisper 模型」</strong> 立即查看当前浏览器硬件加速状态与已缓存模型。
                                  </div>`
                            }

                            <div class="whisper-mirror-bar">
                              <span><strong>模型下载源：</strong>仅下载模型权重时联网（缓存完成后可断网离线使用；清理扩展站点数据后需重新下载）</span>
                              <select id="whisper-mirror-select" aria-label="Whisper 模型下载源">
                                <option value="mirror" ${mirrorMode === 'mirror' ? 'selected' : ''}>国内镜像源 hf-mirror.com（免代理推荐）</option>
                                <option value="official" ${mirrorMode === 'official' ? 'selected' : ''}>HuggingFace 官方源（需国际网络）</option>
                              </select>
                            </div>

                            <div class="whisper-model-list">
                              ${LOCAL_WHISPER_MODELS.map((spec) => {
                                const state = stateMap.get(spec.id);
                                const dl = whisperDownloads.get(spec.id);
                                const isDownloading = Boolean(dl);
                                const isInstalled = Boolean(state?.installed);
                                const isSelected = isSpecSelectedModel(settings.asr.model, spec);
                                const actualSize = formatDiskBytes(state?.cachedBytes);
                                const dlPct = dl ? Math.max(0, Math.min(100, Math.round(dl.progress))) : 0;
                                const errMsg = whisperErrors.get(spec.id) || state?.error;
                                const badgeHtml = isDownloading
                                  ? `<span class="whisper-state-badge downloading">正在下载 ${dlPct}%</span>`
                                  : whisperInspect?.ok
                                    ? isInstalled
                                      ? `<span class="whisper-state-badge installed">已缓存就绪${actualSize ? ` · ${actualSize}` : ''}${state?.cachedDtypeHint ? ` (${state.cachedDtypeHint})` : ''}</span>`
                                      : '<span class="whisper-state-badge missing">缺失未下载</span>'
                                    : '<span class="whisper-state-badge unknown">待检测</span>';
                                return `<div class="whisper-model-item ${isSelected ? 'selected' : ''}" data-whisper-item="${spec.id}">
                                  <div class="whisper-model-row-top">
                                    <div class="whisper-model-name-wrap">
                                      <span class="whisper-model-name">${escapeAttr(spec.name)}</span>
                                      ${spec.badge ? `<span class="meta-pill accent">${escapeAttr(spec.badge)}</span>` : ''}
                                      ${badgeHtml}
                                    </div>
                                    <div class="whisper-model-actions">
                                      ${
                                        isInstalled
                                          ? `<button type="button" class="btn btn-sm ${isSelected ? 'btn-primary' : ''}" data-use-whisper-model="${escapeAttr(spec.repoId)}">
                                              ${isSelected ? '当前已选用' : '使用此模型'}
                                            </button>
                                            <button type="button" class="btn btn-sm btn-danger-ghost" data-delete-whisper-spec="${spec.id}" title="清理此模型的浏览器本地缓存以释放空间">删除缓存</button>`
                                          : `<button type="button" class="btn btn-sm btn-primary" data-download-whisper-spec="${spec.id}" ${isDownloading ? 'disabled' : ''}>
                                              ${isDownloading ? '下载中…' : '下载补齐'}
                                            </button>`
                                      }
                                    </div>
                                  </div>

                                  ${
                                    isDownloading && dl
                                      ? `<div class="whisper-progress-wrap">
                                          <div class="whisper-progress-head">
                                            <span class="whisper-progress-file">${escapeAttr(dl.currentFile ? `正在下载 ${dl.currentFile}` : '正在下载模型权重…')}</span>
                                            <span class="whisper-progress-pct">${
                                              dl.totalBytes > 0
                                                ? `${formatDiskBytes(dl.loadedBytes)} / ${formatDiskBytes(dl.totalBytes)} (${dlPct}%)`
                                                : `${dlPct}%`
                                            }</span>
                                          </div>
                                          <div class="whisper-progress-track">
                                            <div class="whisper-progress-fill" style="width:${dlPct}%;"></div>
                                          </div>
                                        </div>`
                                      : ''
                                  }

                                  <div class="whisper-specs-bar">
                                    <span class="whisper-spec-chip">参数：${escapeAttr(spec.params)}</span>
                                    <span class="whisper-spec-chip">下载体积：${escapeAttr(spec.diskSize)}</span>
                                    <span class="whisper-spec-chip">显存/内存：${escapeAttr(spec.vramNeed)}</span>
                                    <span class="whisper-spec-chip">速度：${escapeAttr(spec.speedRating)}</span>
                                    <span class="whisper-spec-chip">准确度：${escapeAttr(spec.accuracyRating)}</span>
                                  </div>

                                  <div class="pros-cons-box">
                                    <ul class="pc-list">
                                      ${spec.pros
                                        .map(
                                          (p) =>
                                            `<li class="pc-item"><span class="pc-tag pro">优</span><span>${escapeAttr(p)}</span></li>`
                                        )
                                        .join('')}
                                      ${spec.cons
                                        .map(
                                          (c) =>
                                            `<li class="pc-item"><span class="pc-tag con">缺</span><span>${escapeAttr(c)}</span></li>`
                                        )
                                        .join('')}
                                    </ul>
                                  </div>

                                  <div class="asr-best-for"><strong>适合：</strong>${escapeAttr(spec.bestFor)}</div>
                                  ${
                                    errMsg
                                      ? `<div class="whisper-model-error">下载出错：${escapeAttr(errMsg)}</div>`
                                      : ''
                                  }
                                </div>`;
                              }).join('')}
                            </div>
                          </div>`;
                        })()
                      : ''
                  }

                  <div class="field-grid field-grid-2">
                    <div class="field">
                      <label class="field-label" for="asr-preset">转写服务商预设</label>
                      <select id="asr-preset">
                        ${ASR_PRESETS.map(
                          (p) =>
                            `<option value="${p.id}" ${p.id === settings.asr.presetId ? 'selected' : ''}>${escapeAttr(p.label)}</option>`
                        ).join('')}
                      </select>
                      <p class="field-hint">${escapeAttr(asrPreset.docHint)}</p>
                    </div>

                    <div class="field">
                      <label class="field-label" for="asr-lang">默认语音语言代码（如 zh / ja / en / 留空自动）</label>
                      <input id="asr-lang" type="text" value="${escapeAttr(settings.asr.language)}" placeholder="留空自动识别多语言" />
                    </div>
                  </div>

                  ${
                    isBrowserWhisperMode
                      ? `<div class="field">
                          <label class="field-label" for="asr-model">当前选用的浏览器内 Whisper 模型</label>
                          <select id="asr-model">
                            ${LOCAL_WHISPER_MODELS.map((spec) => {
                              const selected = isSpecSelectedModel(settings.asr.model, spec);
                              return `<option value="${escapeAttr(spec.repoId)}" ${selected ? 'selected' : ''}>${escapeAttr(spec.name)}（${escapeAttr(spec.diskSize)} · ${escapeAttr(spec.accuracyRating)}）</option>`;
                            }).join('')}
                          </select>
                          <p class="field-hint">浏览器内运行无需填写接口地址和 API Key；首次使用需联网点击上方「下载补齐」获取模型权重（约 40–724 MB），缓存完成后即可断网离线使用。</p>
                        </div>`
                      : `<div class="field-grid field-grid-2">
                          <div class="field">
                            <label class="field-label" for="asr-base-url">ASR Base URL</label>
                            <input id="asr-base-url" type="url" value="${escapeAttr(settings.asr.baseUrl)}" placeholder="https://api.siliconflow.cn/v1" />
                          </div>
                          <div class="field">
                            <label class="field-label" for="asr-model">ASR 模型名称</label>
                            <input id="asr-model" type="text" value="${escapeAttr(settings.asr.model)}" placeholder="FunAudioLLM/SenseVoiceSmall" />
                            ${
                              asrPreset.suggestedModels.length > 0
                                ? `<div class="chips-row">
                                    ${asrPreset.suggestedModels
                                      .map(
                                        (m) =>
                                          `<button type="button" class="chip asr-model-chip" data-asr-model="${escapeAttr(m)}">${escapeAttr(m)}</button>`
                                      )
                                      .join('')}
                                  </div>`
                                : ''
                            }
                          </div>
                        </div>

                        <div class="field">
                          <label class="field-label" for="asr-api-key">
                            <span>ASR API Key</span>
                            ${
                              asrLocalEndpoint
                                ? '<span class="field-hint">本地自定义接口可留空</span>'
                                : asrPreset.applyUrl
                                  ? `<a class="apply-link" href="${escapeAttr(asrPreset.applyUrl)}" target="_blank" rel="noopener noreferrer">${asrPreset.freeTag ? '免费获取 API Key ↗' : '获取 API Key ↗'}</a>`
                                  : '<span class="field-hint">仅存储于本地浏览器</span>'
                            }
                          </label>
                          <div class="input-with-btn">
                            <input id="asr-api-key" type="${revealAsrKey ? 'text' : 'password'}" value="${escapeAttr(settings.asr.apiKey)}" placeholder="${asrLocalEndpoint ? '可选（本地接口留空即可）' : 'sk-...'}" autocomplete="off" />
                            <button type="button" id="toggle-asr-key-btn" class="btn btn-sm">${revealAsrKey ? '隐藏' : '显示'}</button>
                          </div>
                        </div>`
                  }

                  <div class="toggle-row">
                    <div class="toggle-text">
                      <span class="toggle-title">本地语音切片（VAD）补齐精确时间戳</span>
                      <span class="toggle-sub">${
                        isBrowserWhisperMode
                          ? '浏览器内置 Whisper 原生自带高精度逐句时间戳，本开关仅在使用硅基流动 SenseVoice / TeleSpeech 等纯文本接口时生效'
                          : '开启后，使用硅基流动免费的 SenseVoiceSmall / TeleSpeechASR 也能自动检出人声开口秒数并支持精准跳转'
                      }</span>
                    </div>
                    <input id="asr-vad" class="switch" type="checkbox" ${settings.asr.enableVadTimestamps ? 'checked' : ''} />
                  </div>

                  <div id="asr-status-banner" class="status-banner"></div>

                  <div class="actions-row">
                    <div class="actions-right">
                      <button type="button" id="test-asr-btn" class="btn btn-sm" ${testingAsr ? 'disabled' : ''}>
                        ${testingAsr ? '正在检测…' : isBrowserWhisperMode ? '测试浏览器内模型' : '测试语音连接'}
                      </button>
                      ${
                        isBrowserWhisperMode
                          ? ''
                          : '<button type="button" id="reuse-main-key-btn" class="btn btn-sm">复用当前主配置 Key</button>'
                      }
                    </div>
                    <button type="button" id="save-asr-btn" class="btn btn-primary">保存 ASR 配置</button>
                  </div>
                </section>

                <section class="card" id="custom-templates-card">
                  <div class="card-header">
                    <div>
                      <h2 class="card-title">自定义总结模板</h2>
                      <p class="card-desc">自定义模式不再强加内置模板，由你按需添加（最多 ${MAX_CUSTOM_TEMPLATES} 个）。输入一句粗略想法，即可用 AI 生成精准提示词并二次编辑；时间戳与材料边界约束仍会自动附加。</p>
                    </div>
                    <div class="actions-right">
                      <button type="button" id="tpl-open-manual-btn" class="btn btn-sm">手动新建</button>
                      <button type="button" id="tpl-open-ai-btn" class="btn btn-primary btn-sm">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true" style="margin-right:4px;vertical-align:-2px;"><path d="M12 2.75C12.55 7.45 14.55 9.45 19.25 10C14.55 10.55 12.55 12.55 12 17.25C11.45 12.55 9.45 10.55 4.75 10C9.45 9.45 11.45 7.45 12 2.75Z"/></svg>
                        制作模板
                      </button>
                    </div>
                  </div>

                  ${
                    tplBanner
                      ? `<div class="status-banner visible ${tplBanner.type === 'success' ? 'success' : 'error'}" id="tpl-status-banner">${escapeAttr(tplBanner.text)}</div>`
                      : '<div class="status-banner" id="tpl-status-banner"></div>'
                  }

                  ${
                    tplBuilderOpen
                      ? `<div class="tpl-builder-panel" id="tpl-builder-panel">
                          <div class="tpl-builder-head">
                            <strong>${
                              tplBuilderMode === 'edit'
                                ? '编辑自定义模板'
                                : tplBuilderMode === 'ai'
                                  ? 'AI 制作自定义模板'
                                  : '手动新建自定义模板'
                            }</strong>
                            <span class="field-hint">${
                              tplBuilderMode === 'manual'
                                ? '也可在下方填写想法，让 AI 帮你扩写优化'
                                : '生成后可自由二次编辑，精确修改每一句要求'
                            }</span>
                          </div>

                          <div class="field">
                            <label class="field-label" for="tpl-idea-input">
                              <span>粗略想法（交给 AI 扩写为精准提示词）</span>
                              <span class="field-hint">使用当前主配置模型：${escapeAttr(profile.model || '未配置模型')}</span>
                            </label>
                            <textarea id="tpl-idea-input" rows="2" placeholder="例如：用通俗比喻总结硬核科技视频，重点标出反常识结论、避坑点和参数对比表，最后给 3 条行动建议">${escapeAttr(tplDraftIdea)}</textarea>
                            <div class="tpl-idea-actions">
                              <button type="button" id="tpl-ai-generate-btn" class="btn btn-primary btn-sm" ${tplGenerating ? 'disabled' : ''}>
                                ${tplGenerating ? '正在生成精准提示词…' : tplDraftPrompt.trim() ? '根据想法重新生成' : '生成精准提示词'}
                              </button>
                            </div>
                          </div>

                          <div class="tpl-editor-divider"></div>

                          <div class="field-grid field-grid-2">
                            <div class="field">
                              <label class="field-label" for="tpl-edit-name">模板名称（显示在抽屉按钮上）</label>
                              <input id="tpl-edit-name" type="text" maxlength="40" value="${escapeAttr(tplDraftLabel)}" placeholder="例如：通俗拆解 + 避坑表" />
                            </div>
                            <div class="field">
                              <label class="field-label" for="tpl-edit-desc">一句话简介（悬停提示）</label>
                              <input id="tpl-edit-desc" type="text" maxlength="120" value="${escapeAttr(tplDraftDesc)}" placeholder="例如：用比喻讲清技术原理，并整理避坑点与对比表" />
                            </div>
                          </div>

                          <div class="field">
                            <label class="field-label" for="tpl-edit-prompt">
                              <span>精准提示词正文（可二次编辑精确修改）</span>
                              <span class="field-hint">保存后立即同步到所有 B 站标签页</span>
                            </label>
                            <textarea id="tpl-edit-prompt" rows="9" placeholder="在这里输入或修改 AI 生成的精准提示词…">${escapeAttr(tplDraftPrompt)}</textarea>
                          </div>

                          <div class="actions-row">
                            <span class="field-hint">无需重复写时间戳规则与安全边界，扩展会自动附加</span>
                            <div class="actions-right">
                              <button type="button" id="tpl-cancel-btn" class="btn btn-sm">取消</button>
                              <button type="button" id="tpl-save-btn" class="btn btn-primary">保存模板</button>
                            </div>
                          </div>
                        </div>`
                      : ''
                  }

                  <div class="tpl-list" id="custom-templates-list">
                    ${
                      settings.customTemplates.length === 0
                        ? `<div class="tpl-empty">
                            <p>还没有自定义模板。点击右上角「<strong>制作模板</strong>」输入粗略想法，即可自动生成精准提示词并二次编辑。</p>
                          </div>`
                        : settings.customTemplates
                            .map((tpl) => {
                              const isCurrent = tpl.id === settings.customPromptPresetId;
                              return `<div class="tpl-item ${isCurrent ? 'is-current' : ''}" data-tpl-id="${escapeAttr(tpl.id)}">
                                <div class="tpl-item-main">
                                  <div class="tpl-item-head">
                                    <strong>${escapeAttr(tpl.label)}</strong>
                                    ${isCurrent ? '<span class="tpl-item-badge">当前默认</span>' : ''}
                                  </div>
                                  <p class="tpl-item-desc">${escapeAttr(tpl.shortDesc)}</p>
                                  <pre class="tpl-item-preview">${escapeAttr(tpl.prompt.slice(0, 180))}${tpl.prompt.length > 180 ? '…' : ''}</pre>
                                </div>
                                <div class="tpl-item-actions">
                                  ${
                                    isCurrent
                                      ? ''
                                      : `<button type="button" class="btn btn-sm" data-tpl-action="use" data-tpl-id="${escapeAttr(tpl.id)}">设为默认</button>`
                                  }
                                  <button type="button" class="btn btn-sm" data-tpl-action="edit" data-tpl-id="${escapeAttr(tpl.id)}">编辑</button>
                                  <button type="button" class="btn btn-sm btn-danger-ghost" data-tpl-action="delete" data-tpl-id="${escapeAttr(tpl.id)}">删除</button>
                                </div>
                              </div>`;
                            })
                            .join('')
                    }
                  </div>
                </section>

                <section class="card">
                  <div class="card-header">
                    <div>
                      <h2 class="card-title">本地用量统计</h2>
                      <p class="card-desc">累计统计你在本机完成的总结、追问、翻译与 Token 消耗。</p>
                    </div>
                    <button type="button" id="reset-stats-btn" class="btn btn-sm btn-danger-ghost">清零统计</button>
                  </div>
                  <div class="stats-grid">
                    <div class="stat-box">
                      <span class="stat-value">${stats.totalSummaries}</span>
                      <span class="stat-label">累计视频总结</span>
                    </div>
                    <div class="stat-box">
                      <span class="stat-value">${stats.totalChats}</span>
                      <span class="stat-label">视频追问次数</span>
                    </div>
                    <div class="stat-box">
                      <span class="stat-value">${stats.totalTranslations + stats.totalAsrRuns}</span>
                      <span class="stat-label">翻译 / ASR 次数</span>
                    </div>
                    <div class="stat-box">
                      <span class="stat-value">${formatCompactNumber(stats.totalTokens)}</span>
                      <span class="stat-label">累计 Token 消耗</span>
                    </div>
                  </div>
                </section>

                <section class="card">
                  <div class="card-header">
                    <div>
                      <h2 class="card-title">配置与知识库备份迁移（导入 / 导出）</h2>
                      <p class="card-desc">换设备或重装浏览器时，一键备份或无损合并恢复全部模型方案、ASR 配置、历史总结与跨视频知识库收藏。</p>
                    </div>
                  </div>
                  <div class="field-grid" style="gap: 6px;">
                    <label class="inline-check">
                      <input type="checkbox" id="export-include-data" checked />
                      <span>同时备份历史总结记录与跨视频知识库收藏（推荐）</span>
                    </label>
                    <label class="inline-check">
                      <input type="checkbox" id="export-include-secrets" />
                      <span>导出文件包含 API Key（默认脱敏更安全）</span>
                    </label>
                  </div>
                  <div class="actions-row">
                    <span class="field-hint">导入时自动保留原有历史与收藏并去重合并</span>
                    <div class="actions-right">
                      <input type="file" id="import-config-file" accept=".json,application/json" style="display:none;" />
                      <button type="button" id="import-config-btn" class="btn">导入备份 JSON</button>
                      <button type="button" id="export-config-btn" class="btn btn-primary">导出备份 JSON</button>
                    </div>
                  </div>
                </section>`
              : `<div class="footer-tip">打开 B 站视频/番剧页，点击三连旁「AI 总结」或按 <kbd>Alt</kbd> + <kbd>S</kbd> 唤起面板</div>`
          }
        </main>
      </div>
    `;

    updateBannerDom();
    bindEvents();
  };

  const bindEvents = () => {
    container.querySelector('#open-options-btn')?.addEventListener('click', () => {
      void chrome.runtime.openOptionsPage();
    });

    container.querySelector('#open-wizard-btn')?.addEventListener('click', () => {
      void chrome.runtime.openOptionsPage();
    });

    container.querySelector('#dismiss-wizard-btn')?.addEventListener('click', async () => {
      settings.onboardingCompleted = true;
      try {
        await commitSettings();
        banner = null;
      } catch (err) {
        settings.onboardingCompleted = false;
        setBanner('error', `暂时无法收起向导：${errorText(err, '请稍后重试。')}`, 8000);
      }
      render();
    });

    container.querySelector('#apply-budget-btn')?.addEventListener('click', () => {
      const select = container.querySelector<HTMLSelectElement>('#budget-preset-select');
      const input = container.querySelector<HTMLInputElement>('#max-tokens');
      const tokens = Number(select?.value);
      if (!input || !Number.isFinite(tokens)) return;
      input.value = String(tokens);
      syncFormToState();
      const guidance = getBudgetGuidance(settings, tokens);
      const el = container.querySelector<HTMLElement>('#budget-guidance');
      if (el) {
        el.textContent = `${guidance.text} 已填入推荐值，保存配置后生效。`;
        el.classList.toggle('warn', guidance.belowRecommended);
      }
    });

    container.querySelector('#max-tokens')?.addEventListener('input', (e) => {
      const input = e.target as HTMLInputElement;
      const tokens = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(tokens)) return;
      syncFormToState();
      const guidance = getBudgetGuidance(settings, tokens);
      const el = container.querySelector<HTMLElement>('#budget-guidance');
      if (el) {
        el.textContent = guidance.text;
        el.classList.toggle('warn', guidance.belowRecommended);
      }
    });

    for (const selector of ['#base-url', '#api-key', '#model-name']) {
      container.querySelector(selector)?.addEventListener('input', () => {
        if (!connectionResult) return;
        connectionResult = null;
        container.querySelector('#connection-report')?.remove();
      });
    }

    container.querySelector('#profile-select')?.addEventListener('change', async (e) => {
      syncFormToState();
      connectionResult = null;
      const targetId = (e.target as HTMLSelectElement).value;
      settings.activeProfileId = targetId;
      try {
        const access = await requestHostAccess(modelAccessPatterns());
        await commitSettings();
        if (!access.granted) {
          setBanner(
            'error',
            `已切换配置，但${formatHostAccessError('调用所选模型接口', access)}`,
            8000
          );
        } else {
          banner = null;
        }
      } catch (err) {
        discardUnsavedSettings();
        setBanner('error', `切换配置失败，未保存：${errorText(err, '请稍后重试。')}`, 8000);
      }
      render();
    });

    container.querySelector('#add-profile-btn')?.addEventListener('click', async () => {
      syncFormToState();
      connectionResult = null;
      const newId = `profile-${Date.now()}`;
      const newProfile: ModelProfile = {
        id: newId,
        name: `自定义配置 ${settings.profiles.length + 1}`,
        providerId: 'custom',
        baseUrl: '',
        apiKey: '',
        model: '',
        temperature: 0.3,
        maxTokens: 4096
      };
      settings.profiles.push(newProfile);
      settings.activeProfileId = newId;
      try {
        await commitSettings();
        setBanner('success', '已新建空白自定义方案，请填写你自己的接口地址、Key 与模型名称后保存。', 2800);
      } catch (err) {
        discardUnsavedSettings();
        setBanner('error', `新建方案失败，未保存：${errorText(err, '请稍后重试。')}`, 8000);
      }
      render();
    });

    container.querySelector('#reset-profile-btn')?.addEventListener('click', () => {
      syncFormToState();
      connectionResult = null;
      const profile = getCurrentProfile();
      profile.providerId = 'custom';
      profile.baseUrl = '';
      profile.apiKey = '';
      profile.model = '';
      profile.name = '自定义模型配置';
      setBanner('success', '已清空当前方案，请填写你自己的文字模型配置后点击保存。', 2800);
      render();
    });

    container.querySelector('#delete-profile-btn')?.addEventListener('click', async () => {
      if (settings.profiles.length <= 1) return;
      connectionResult = null;
      const current = getCurrentProfile();
      settings.profiles = settings.profiles.filter((p) => p.id !== current.id);
      settings.activeProfileId = settings.profiles[0].id;
      try {
        await commitSettings();
        setBanner('success', `已删除方案「${current.name}」。`, 2400);
      } catch (err) {
        discardUnsavedSettings();
        setBanner('error', `删除方案失败，未保存：${errorText(err, '请稍后重试。')}`, 8000);
      }
      render();
    });

    container.querySelectorAll<HTMLButtonElement>('[data-free-asr]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncFormToState();
        const presetId = btn.dataset.freeAsr as AsrPresetId;
        const preset = getAsrPresetById(presetId);
        settings.asr.enabled = true;
        settings.asr.presetId = presetId;
        settings.asr.baseUrl = preset.baseUrl;
        settings.asr.model = btn.dataset.freeAsrModel || preset.defaultModel;
        if (presetId === 'siliconflow') {
          settings.asr.enableVadTimestamps = true;
          // 如果主配置已经是硅基流动且有 Key，顺手自动填入实现真正 0 复制粘贴！
          const mainProfile = getCurrentProfile();
          if (mainProfile.providerId === 'siliconflow' && mainProfile.apiKey.trim() && !settings.asr.apiKey.trim()) {
            settings.asr.apiKey = mainProfile.apiKey.trim();
          }
        }
        setAsrBanner(
          'success',
          `已切到语音方案「${preset.label} · ${settings.asr.model}」，点击保存 ASR 配置即可生效！`
        );
        render();
        if (presetId === 'local') {
          void inspectLocalWhisperModels({ silent: true });
        }
      });
    });

    container.querySelector('#inspect-whisper-btn')?.addEventListener('click', () => {
      void inspectLocalWhisperModels({ silent: false });
    });

    container.querySelector('#whisper-mirror-select')?.addEventListener('change', () => {
      void persistCurrent('本地 Whisper 下载源偏好已保存。');
    });

    container.querySelectorAll<HTMLButtonElement>('[data-use-whisper-model]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const modelId = btn.dataset.useWhisperModel || '';
        if (!modelId) return;
        syncFormToState();
        settings.asr.enabled = true;
        settings.asr.presetId = 'local';
        settings.asr.baseUrl = 'browser://local-whisper';
        settings.asr.model = modelId;
        try {
          await commitSettings();
          setAsrBanner('success', `已切换并保存浏览器内 Whisper 模型：${modelId}`);
        } catch (err) {
          discardUnsavedSettings();
          setAsrBanner('error', `切换语音模型失败，未保存：${errorText(err, '请稍后重试。')}`);
        }
        render();
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-download-whisper-spec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const specId = btn.dataset.downloadWhisperSpec as WhisperModelSpec['id'];
        const spec = LOCAL_WHISPER_MODELS.find((item) => item.id === specId);
        if (!spec) return;
        void triggerDownloadWhisperModel(spec);
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-delete-whisper-spec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const specId = btn.dataset.deleteWhisperSpec as WhisperModelSpec['id'];
        const spec = LOCAL_WHISPER_MODELS.find((item) => item.id === specId);
        if (!spec) return;
        void triggerDeleteWhisperModel(spec);
      });
    });

    container.querySelectorAll<HTMLButtonElement>('.asr-model-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const model = chip.dataset.asrModel || '';
        const input = container.querySelector<HTMLInputElement>('#asr-model');
        if (input) {
          input.value = model;
          input.focus();
        }
      });
    });

    container.querySelector('#reuse-main-key-btn')?.addEventListener('click', async () => {
      syncFormToState();
      const profile = getCurrentProfile();
      if (!profile.apiKey.trim()) {
        setBanner('error', '当前主配置还没有填写 API Key，请先在上方填写后再复用。', 3000);
        return;
      }
      settings.asr.apiKey = profile.apiKey.trim();
      settings.asr.enabled = true;
      if (profile.providerId === 'siliconflow') {
        const sf = getAsrPresetById('siliconflow');
        settings.asr.presetId = 'siliconflow';
        settings.asr.baseUrl = sf.baseUrl;
        settings.asr.model = sf.defaultModel;
        settings.asr.enableVadTimestamps = true;
      }
      const insecureAsr = insecureEndpointReason(settings.asr.baseUrl);
      if (settings.asr.presetId !== 'local' && insecureAsr) {
        discardUnsavedSettings();
        setBanner('error', `未复用 API Key：${insecureAsr}`, 10000);
        render();
        return;
      }
      try {
        await commitSettings();
        setBanner('success', '已复用主配置 API Key 并自动开启免费语音转写！', 3000);
      } catch (err) {
        discardUnsavedSettings();
        setBanner('error', `复用 Key 失败，未保存：${errorText(err, '请稍后重试。')}`, 8000);
      }
      render();
    });

    container.querySelector('#test-asr-btn')?.addEventListener('click', async () => {
      if (testingAsr) return;
      syncFormToState();
      const insecureAsr = settings.asr.presetId === 'local'
        ? null
        : insecureEndpointReason(settings.asr.baseUrl);
      if (insecureAsr) {
        setAsrBanner('error', `无法检测语音接口：${insecureAsr}`);
        render();
        return;
      }
      const access = await requestHostAccess(asrAccessPatterns());
      if (!access.granted) {
        setAsrBanner('error', formatHostAccessError('检测语音转写接口', access));
        render();
        return;
      }
      testingAsr = true;
      setAsrBanner('success', `正在检测语音转写接口（${settings.asr.model || '目标模型'}）…`);
      render();

      try {
        const result = (await chrome.runtime.sendMessage({
          type: 'TEST_ASR_CONNECTION',
          asr: {
            presetId: settings.asr.presetId,
            baseUrl: settings.asr.baseUrl,
            apiKey: settings.asr.apiKey,
            model: settings.asr.model,
            language: settings.asr.language,
            whisperMirror: settings.asr.whisperMirror || 'mirror'
          }
        })) as TestConnectionResult;

        if (result?.ok) {
          settings.asr.enabled = true;
          await commitSettings();
          setAsrBanner(
            'success',
            `语音转写接口连通正常（耗时 ${result.latencyMs}ms · ${result.replyPreview ?? '就绪'}），已自动启用并保存！`
          );
        } else {
          setAsrBanner('error', result?.error || '语音转写连接失败，请检查地址与服务状态。');
        }
      } catch (err) {
        setAsrBanner('error', `检测或保存失败：${errorText(err, '请稍后重试。')}`);
      } finally {
        testingAsr = false;
        render();
      }
    });

    container.querySelector('#asr-vad')?.addEventListener('change', () => {
      void persistCurrent('本地语音切片（VAD）设置已保存。');
    });

    container.querySelector('#provider-preset')?.addEventListener('change', (e) => {
      syncFormToState();
      connectionResult = null;
      const nextPresetId = (e.target as HTMLSelectElement).value as ProviderPresetId;
      const preset = getPresetById(nextPresetId);
      const profile = getCurrentProfile();
      profile.providerId = nextPresetId;
      if (preset.baseUrl) profile.baseUrl = preset.baseUrl;
      if (preset.defaultModel) profile.model = preset.defaultModel;
      if (isDefaultPresetProfileName(profile.name)) {
        profile.name = getShortPresetName(preset.label);
      }
      render();
    });

    container.querySelector('#asr-preset')?.addEventListener('change', (e) => {
      syncFormToState();
      const nextId = (e.target as HTMLSelectElement).value as AsrPresetId;
      const preset = getAsrPresetById(nextId);
      settings.asr.presetId = nextId;
      if (preset.baseUrl) {
        settings.asr.baseUrl = preset.baseUrl;
      } else if (settings.asr.baseUrl.trim().toLowerCase().startsWith('browser://')) {
        // 切出内置离线 Whisper 到自定义兼容接口时，清除虚拟协议地址
        settings.asr.baseUrl = '';
      }
      if (preset.defaultModel) {
        settings.asr.model = preset.defaultModel;
      }
      render();
      if (nextId === 'local') {
        void inspectLocalWhisperModels({ silent: true });
      }
    });

    if (settings.asr.presetId === 'local') {
      container.querySelector<HTMLSelectElement>('#asr-model')?.addEventListener('change', (e) => {
        settings.asr.model = (e.target as HTMLSelectElement).value;
        render();
      });
    }

    container.querySelector('#toggle-key-btn')?.addEventListener('click', () => {
      syncFormToState();
      revealApiKey = !revealApiKey;
      render();
    });

    container.querySelector('#toggle-asr-key-btn')?.addEventListener('click', () => {
      syncFormToState();
      revealAsrKey = !revealAsrKey;
      render();
    });

    container.querySelectorAll<HTMLButtonElement>('.model-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const model = chip.dataset.model || '';
        connectionResult = null;
        const input = container.querySelector<HTMLInputElement>('#model-name');
        if (input) {
          input.value = model;
          input.focus();
        }
      });
    });

    const saveHandler = async (tip: string, scope: 'model' | 'asr' | 'all') => {
      syncFormToState();
      const insecureModel = scope === 'asr'
        ? null
        : insecureEndpointReason(getCurrentProfile().baseUrl);
      const insecureAsr = scope === 'model' || settings.asr.presetId === 'local'
        ? null
        : insecureEndpointReason(settings.asr.baseUrl);
      const insecure = insecureModel || insecureAsr;
      if (insecure) {
        discardUnsavedSettings();
        setBanner('error', `配置未保存：${insecure}`, 10000);
        render();
        return;
      }
      const patterns =
        scope === 'model'
          ? modelAccessPatterns()
          : scope === 'asr'
            ? asrAccessPatterns()
            : [...new Set([...modelAccessPatterns(), ...asrAccessPatterns()])];
      const wasOnboarded = settings.onboardingCompleted;
      if (scope !== 'asr') settings.onboardingCompleted = true;
      // 保存按钮是用户手势，先申请接口域名访问权限；无论是否获准都保存配置。
      try {
        const access = await requestHostAccess(patterns);
        await commitSettings();
        if (!access.granted) {
          setBanner(
            'error',
            `配置已保存，但${formatHostAccessError('调用当前接口', access)}`,
            8000
          );
        } else {
          setBanner('success', tip, 2600);
        }
      } catch (err) {
        settings.onboardingCompleted = wasOnboarded;
        setBanner('error', `配置未保存：${errorText(err, '请稍后重试。')}`, 10000);
        render();
        return;
      }
      render();
    };

    container.querySelector('#save-btn')?.addEventListener('click', () => {
      void saveHandler('配置已保存，立即在 B 站页面生效。', 'model');
    });

    container.querySelector('#save-asr-btn')?.addEventListener('click', () => {
      void saveHandler('语音转写（ASR）配置已保存。', 'asr');
    });

    container.querySelector('#save-all-btn')?.addEventListener('click', () => {
      void saveHandler('全部设置已保存。', 'all');
    });

    container.querySelector('#jump-default-mode-btn')?.addEventListener('click', () => {
      const card = container.querySelector<HTMLElement>('#default-mode-card');
      if (!card) return;
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
      container.querySelector<HTMLSelectElement>('#default-mode')?.focus({ preventScroll: true });
    });

    const applyDefaultGroupSelection = (nextGroupRaw: unknown, customTip?: string) => {
      const nextGroup = normalizeSummaryModeGroup(nextGroupRaw);
      const nextMode = getDefaultSummaryModeForGroup(nextGroup);
      const groupSelect = container.querySelector<HTMLSelectElement>('#default-mode-group');
      if (groupSelect) groupSelect.value = nextGroup;
      const modeSelect = container.querySelector<HTMLSelectElement>('#default-mode');
      if (modeSelect) {
        modeSelect.innerHTML = getSummaryModeOptionsForGroup(nextGroup)
          .map((opt) => `<option value="${opt.id}">${escapeAttr(opt.label)} — ${escapeAttr(opt.shortDesc)}</option>`)
          .join('');
        modeSelect.value = nextMode;
      }
      const summaryLabel = formatDefaultModeSummary(
        nextGroup,
        nextMode,
        settings.customPromptPresetId,
        settings.customTemplates
      );
      void persistCurrent(
        customTip || `已设为默认：${summaryLabel}（已同步到 B 站标签页）。`,
        'prefs'
      ).then(() => render());
    };

    container.querySelectorAll<HTMLButtonElement>('.default-group-card[data-default-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextGroup = normalizeSummaryModeGroup(btn.dataset.defaultGroup);
        if (nextGroup === settings.defaultModeGroup) return;
        applyDefaultGroupSelection(nextGroup);
      });
    });

    container.querySelector('#reset-default-mode-btn')?.addEventListener('click', () => {
      applyDefaultGroupSelection('browse', '已恢复初始默认：正常刷视频模式 · 标准总结。');
    });

    container.querySelector('#default-mode-group')?.addEventListener('change', (event) => {
      applyDefaultGroupSelection((event.target as HTMLSelectElement | null)?.value);
    });

    container.querySelector('#default-mode')?.addEventListener('change', () => {
      syncFormToState();
      const summaryLabel = formatDefaultModeSummary(
        settings.defaultModeGroup,
        settings.defaultMode,
        settings.customPromptPresetId,
        settings.customTemplates
      );
      void persistCurrent(`已设为默认：${summaryLabel}（已同步到 B 站标签页）。`, 'prefs').then((ok) => {
        if (ok) render();
      });
    });

    container.querySelector('#jump-custom-templates-btn')?.addEventListener('click', () => {
      const card = container.querySelector<HTMLElement>('#custom-templates-card');
      if (!card) return;
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
    });

    container.querySelectorAll<HTMLButtonElement>('.mode-compare-set-btn[data-compare-group][data-compare-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextGroup = normalizeSummaryModeGroup(btn.dataset.compareGroup);
        const rawMode = btn.dataset.compareMode as SummaryMode;
        const nextMode = isSummaryModeInGroup(nextGroup, rawMode)
          ? rawMode
          : getDefaultSummaryModeForGroup(nextGroup);
        const groupSelect = container.querySelector<HTMLSelectElement>('#default-mode-group');
        if (groupSelect) groupSelect.value = nextGroup;
        const modeSelect = container.querySelector<HTMLSelectElement>('#default-mode');
        if (modeSelect) {
          modeSelect.innerHTML = getSummaryModeOptionsForGroup(nextGroup)
            .map((opt) => `<option value="${opt.id}">${escapeAttr(opt.label)} — ${escapeAttr(opt.shortDesc)}</option>`)
            .join('');
          modeSelect.value = nextMode;
        }
        syncFormToState();
        const summaryLabel = formatDefaultModeSummary(
          nextGroup,
          nextMode,
          settings.customPromptPresetId,
          settings.customTemplates
        );
        void persistCurrent(`已设为默认：${summaryLabel}（已同步到 B 站标签页）。`, 'prefs').then((ok) => {
          if (ok) render();
        });
      });
    });

    container.querySelector('#default-custom-preset')?.addEventListener('change', () => {
      syncFormToState();
      const summaryLabel = formatDefaultModeSummary(
        settings.defaultModeGroup,
        settings.defaultMode,
        settings.customPromptPresetId,
        settings.customTemplates
      );
      void persistCurrent(`已更新默认自定义模板：${summaryLabel}。`, 'prefs').then((ok) => {
        if (ok) render();
      });
    });

    container.querySelector('#auto-fallback')?.addEventListener('change', () => {
      void persistCurrent('无字幕降级偏好已保存。', 'prefs');
    });

    container.querySelector('#enable-markers')?.addEventListener('change', () => {
      void persistCurrent('进度条章节打点偏好已保存。', 'prefs');
    });

    container.querySelector('#detect-sponsor')?.addEventListener('change', () => {
      void persistCurrent('恰饭片段识别偏好已保存。', 'prefs');
    });

    container.querySelector('#enable-sponsor-skip')?.addEventListener('change', () => {
      void persistCurrent('恰饭手动跳过浮窗设置已保存。', 'prefs');
    });

    container.querySelector('#enable-comment-crosscheck')?.addEventListener('change', () => {
      void persistCurrent('评论区交叉核验设置已保存。', 'prefs');
    });

    container.querySelector('#enable-browse-preview')?.addEventListener('change', () => {
      void persistCurrent('播放页外防标题党与清库存助手开关已保存。', 'prefs');
    });

    container.querySelector('#enable-floating-chat')?.addEventListener('change', () => {
      const check = container.querySelector<HTMLInputElement>('#enable-floating-chat');
      const sub = container.querySelector<HTMLElement>('.floating-chat-subsettings');
      if (sub && check) sub.hidden = !check.checked;
      void persistCurrent('独立提问悬浮窗开关已保存。', 'prefs');
    });

    const fcOpacityInput = container.querySelector<HTMLInputElement>('#floating-chat-opacity');
    if (fcOpacityInput) {
      const updatePreview = () => {
        const pct = Math.max(10, Math.min(100, Math.round(Number(fcOpacityInput.value) || 45)));
        const valEl = container.querySelector<HTMLElement>('#floating-chat-opacity-val');
        const previewEl = container.querySelector<HTMLElement>('#floating-chat-opacity-preview');
        if (valEl) valEl.textContent = `${pct}%`;
        if (previewEl) previewEl.style.opacity = String(pct / 100);
      };
      fcOpacityInput.addEventListener('input', updatePreview);
      fcOpacityInput.addEventListener('change', () => {
        updatePreview();
        void persistCurrent('提问悬浮窗空闲透明度已保存。', 'prefs');
      });
    }

    container.querySelector('#floating-chat-auto-pause')?.addEventListener('change', () => {
      void persistCurrent('提问悬浮窗自动暂停设置已保存。', 'prefs');
    });

    container.querySelector('#continuation-mode')?.addEventListener('change', () => {
      void persistCurrent('自动续写偏好已保存。', 'prefs');
    });

    container.querySelector('#max-continuations')?.addEventListener('change', () => {
      void persistCurrent('自动续写次数上限已保存。', 'prefs');
    });

    container.querySelector('#enable-visual-evidence')?.addEventListener('change', () => {
      void persistCurrent('本地画面文字证据偏好已保存。', 'prefs');
    });

    container.querySelector('#asr-enabled')?.addEventListener('change', async () => {
      syncFormToState();
      const insecureAsr = settings.asr.enabled && settings.asr.presetId !== 'local'
        ? insecureEndpointReason(settings.asr.baseUrl)
        : null;
      if (insecureAsr) {
        discardUnsavedSettings();
        setBanner('error', `未开启语音转写：${insecureAsr}`, 10000);
        render();
        return;
      }
      try {
        const access = await requestHostAccess(settings.asr.enabled ? asrAccessPatterns() : []);
        if (!(await persistCurrent())) {
          render();
          return;
        }
        if (!access.granted) {
          setBanner(
            'error',
            `已开启语音转写，但${formatHostAccessError('调用语音转写接口', access)}`,
            8000
          );
        } else {
          setBanner('success', '语音转写（ASR）开关已更新。', 2600);
        }
      } catch (err) {
        setBanner('error', `语音转写开关未保存：${errorText(err, '请稍后重试。')}`, 8000);
      }
      render();
    });

    container.querySelector('#theme-pref')?.addEventListener('change', () => {
      void persistCurrent('外观偏好已更新。', 'prefs');
    });

    const openTemplateBuilder = (builderMode: 'ai' | 'manual' | 'edit', tpl?: CustomPromptTemplate) => {
      if (builderMode !== 'edit' && settings.customTemplates.length >= MAX_CUSTOM_TEMPLATES) {
        tplBanner = { type: 'error', text: `最多保存 ${MAX_CUSTOM_TEMPLATES} 个自定义模板，请先删除不需要的模板。` };
        render();
        return;
      }
      tplBanner = null;
      tplBuilderOpen = true;
      tplBuilderMode = builderMode;
      tplEditingId = tpl?.id ?? null;
      tplDraftIdea = '';
      tplDraftLabel = tpl?.label ?? '';
      tplDraftDesc = tpl?.shortDesc ?? '';
      tplDraftPrompt = tpl?.prompt ?? '';
      render();
      const focusTarget =
        builderMode === 'ai'
          ? container.querySelector<HTMLElement>('#tpl-idea-input')
          : container.querySelector<HTMLElement>('#tpl-edit-name');
      focusTarget?.focus({ preventScroll: false });
    };

    container.querySelector('#tpl-open-ai-btn')?.addEventListener('click', () => {
      openTemplateBuilder('ai');
    });

    container.querySelector('#tpl-open-manual-btn')?.addEventListener('click', () => {
      openTemplateBuilder('manual');
    });

    container.querySelector('#tpl-cancel-btn')?.addEventListener('click', () => {
      tplBuilderOpen = false;
      tplEditingId = null;
      tplDraftIdea = '';
      tplDraftLabel = '';
      tplDraftDesc = '';
      tplDraftPrompt = '';
      tplBanner = null;
      render();
    });

    container.querySelector('#tpl-ai-generate-btn')?.addEventListener('click', async () => {
      if (tplGenerating) return;
      syncFormToState();
      const idea = tplDraftIdea.trim();
      if (!idea) {
        tplBanner = { type: 'error', text: '请先输入你的粗略想法，再点击生成。' };
        render();
        container.querySelector<HTMLTextAreaElement>('#tpl-idea-input')?.focus();
        return;
      }
      const activeProf = getActiveProfile(settings);
      const insecure = insecureEndpointReason(activeProf.baseUrl);
      if (!activeProf.baseUrl.trim() || !activeProf.model.trim()) {
        tplBanner = { type: 'error', text: '请先在页面上方配置并保存可用的 AI 模型，再用 AI 制作模板。' };
        render();
        return;
      }
      if (insecure) {
        tplBanner = { type: 'error', text: insecure };
        render();
        return;
      }
      const access = await requestHostAccess(permissionPatternsForUrls([activeProf.baseUrl]));
      if (!access.granted) {
        tplBanner = { type: 'error', text: formatHostAccessError('调用模型制作模板', access) };
        render();
        return;
      }
      tplGenerating = true;
      tplBanner = null;
      render();
      try {
        const res = (await chrome.runtime.sendMessage({
          type: 'GENERATE_CUSTOM_TEMPLATE',
          idea,
          profileId: settings.activeProfileId
        })) as GenerateCustomTemplateResult | undefined;
        if (!res?.ok || !res.template) {
          tplBanner = {
            type: 'error',
            text: res?.error || '生成失败，请检查模型配置或稍后重试。'
          };
        } else {
          tplDraftLabel = res.template.label;
          tplDraftDesc = res.template.shortDesc;
          tplDraftPrompt = res.template.prompt;
          tplBanner = {
            type: 'success',
            text: `已用 ${res.modelLabel || activeProf.model} 生成精准提示词！请在下方二次编辑确认后点击「保存模板」。`
          };
        }
      } catch (err) {
        tplBanner = {
          type: 'error',
          text: `调用后台生成模板失败：${errorText(err, '请稍后重试。')}`
        };
      } finally {
        tplGenerating = false;
        render();
        container.querySelector<HTMLTextAreaElement>('#tpl-edit-prompt')?.focus({ preventScroll: false });
      }
    });

    container.querySelector('#tpl-save-btn')?.addEventListener('click', async () => {
      syncFormToState();
      const label = tplDraftLabel.trim().slice(0, 40);
      const shortDesc = tplDraftDesc.trim().slice(0, 120) || '用户自定义总结模板';
      const prompt = tplDraftPrompt.trim().slice(0, 8000);
      if (!label) {
        tplBanner = { type: 'error', text: '请填写模板名称。' };
        render();
        container.querySelector<HTMLInputElement>('#tpl-edit-name')?.focus();
        return;
      }
      if (!prompt) {
        tplBanner = { type: 'error', text: '请填写精准提示词正文（或先用 AI 生成）。' };
        render();
        container.querySelector<HTMLTextAreaElement>('#tpl-edit-prompt')?.focus();
        return;
      }
      const now = Date.now();
      let savedId: string;
      const nextList = settings.customTemplates.slice();
      if (tplEditingId) {
        const idx = nextList.findIndex((item) => item.id === tplEditingId);
        if (idx >= 0) {
          nextList[idx] = { ...nextList[idx], label, shortDesc, prompt, updatedAt: now };
          savedId = nextList[idx].id;
        } else {
          savedId = createCustomTemplateId();
          nextList.push({ id: savedId, label, shortDesc, prompt, createdAt: now, updatedAt: now });
        }
      } else {
        savedId = createCustomTemplateId();
        nextList.push({ id: savedId, label, shortDesc, prompt, createdAt: now, updatedAt: now });
      }
      settings.customTemplates = nextList;
      if (!settings.customPromptPresetId || nextList.length === 1) {
        settings.customPromptPresetId = savedId;
      }
      try {
        await commitSettings();
        tplBuilderOpen = false;
        tplEditingId = null;
        tplDraftIdea = '';
        tplDraftLabel = '';
        tplDraftDesc = '';
        tplDraftPrompt = '';
        tplBanner = { type: 'success', text: `已保存模板「${label}」，并已同步到 B 站标签页。` };
      } catch (err) {
        tplBanner = { type: 'error', text: `保存模板失败：${errorText(err, '请稍后重试。')}` };
      }
      render();
    });

    container.querySelector('#custom-templates-list')?.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-tpl-action]');
      if (!btn) return;
      const action = btn.dataset.tplAction;
      const tplId = btn.dataset.tplId || '';
      const tpl = settings.customTemplates.find((item) => item.id === tplId);
      if (!tpl) return;
      if (action === 'edit') {
        openTemplateBuilder('edit', tpl);
        return;
      }
      if (action === 'use') {
        settings.customPromptPresetId = tpl.id;
        try {
          await commitSettings();
          tplBanner = { type: 'success', text: `已将「${tpl.label}」设为默认自定义模板。` };
        } catch (err) {
          tplBanner = { type: 'error', text: `更新默认模板失败：${errorText(err, '请稍后重试。')}` };
        }
        render();
        return;
      }
      if (action === 'delete') {
        if (!window.confirm(`确定删除自定义模板「${tpl.label}」吗？`)) return;
        const nextList = settings.customTemplates.filter((item) => item.id !== tpl.id);
        settings.customTemplates = nextList;
        if (settings.customPromptPresetId === tpl.id) {
          settings.customPromptPresetId = nextList[0]?.id ?? '';
        }
        try {
          await commitSettings();
          if (tplEditingId === tpl.id) {
            tplBuilderOpen = false;
            tplEditingId = null;
          }
          tplBanner = { type: 'success', text: `已删除模板「${tpl.label}」。` };
        } catch (err) {
          tplBanner = { type: 'error', text: `删除模板失败：${errorText(err, '请稍后重试。')}` };
        }
        render();
      }
    });

    container.querySelector('#reset-stats-btn')?.addEventListener('click', async () => {
      try {
        stats = await resetUsageStats();
        setBanner('success', '用量统计已清零。', 2400);
        render();
      } catch (err) {
        setBanner('error', `用量统计清零失败：${errorText(err, '请稍后重试。')}`, 8000);
      }
    });

    container.querySelector('#export-config-btn')?.addEventListener('click', async () => {
      try {
        syncFormToState();
        // 导出前读取最新存档，叠加本页尚未保存的脏字段，避免导出过期设置。
        const dirty = getDirtySettingsPatch(settingsBaseline, settings);
        const latest = await loadSettings();
        settings = normalizeSettings({ ...latest, ...dirty });
        settingsBaseline = normalizeSettings(latest);
        const includeSecrets = Boolean(
          container.querySelector<HTMLInputElement>('#export-include-secrets')?.checked
        );
        const includeData = Boolean(
          container.querySelector<HTMLInputElement>('#export-include-data')?.checked
        );
        const [history, bookmarks] = includeData
          ? await Promise.all([loadHistory(), loadBookmarks()])
          : [undefined, undefined];
        const jsonText = serializeSettingsForExport(settings, includeSecrets, {
          history,
          bookmarks
        });
        const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `bili-ai-summary-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        const dataPart = includeData
          ? `（含 ${history?.length ?? 0} 条历史、${bookmarks?.length ?? 0} 条知识库收藏）`
          : '';
        render();
        setBanner(
          'success',
          `${includeSecrets ? '已导出完整备份（含 API Key，请妥善保管）' : '已导出脱敏备份'}${dataPart}。`,
          3600
        );
      } catch (err) {
        setBanner('error', `导出失败：${errorText(err, '请稍后重试。')}`, 8000);
      }
    });

    const importFileInput = container.querySelector<HTMLInputElement>('#import-config-file');
    container.querySelector('#import-config-btn')?.addEventListener('click', () => {
      importFileInput?.click();
    });
    importFileInput?.addEventListener('change', async () => {
      const file = importFileInput.files?.[0];
      if (!file) return;
      let rollbackSettings: ExtensionSettings | null = null;
      let importedProfileCount = 0;
      let settingsSaved = false;
      try {
        const text = await file.text();
        const imported = parseImportedBackup(text);
        const unsafeProfile = imported.settings.profiles.find((item) =>
          insecureEndpointReason(item.baseUrl)
        );
        if (unsafeProfile) {
          throw new Error(
            `导入已取消：配置「${unsafeProfile.name || unsafeProfile.id}」的接口地址不允许使用明文 HTTP 或非 HTTPS 协议。`
          );
        }
        const unsafeAsr = imported.settings.asr.presetId === 'local'
          ? null
          : insecureEndpointReason(imported.settings.asr.baseUrl);
        if (unsafeAsr) {
          throw new Error(`导入已取消：语音转写（ASR）的${unsafeAsr}`);
        }
        const importedPatterns = [
          ...new Set([
            ...permissionPatternsForUrls([getActiveProfile(imported.settings).baseUrl]),
            ...(imported.settings.asr.presetId === 'local' ||
            imported.settings.asr.baseUrl.startsWith('browser://')
              ? []
              : permissionPatternsForUrls([imported.settings.asr.baseUrl]))
          ])
        ];
        // 第一阶段：权限请求与表单校验都在任何写入之前完成。
        const access = await requestHostAccess(importedPatterns);
        rollbackSettings = normalizeSettings(settingsBaseline);
        importedProfileCount = imported.settings.profiles.length;
        // 第二阶段：设置、历史与收藏交给后台队列，在同一个事务性任务内合并并一次性 storage.local.set。
        // 预设只保留其他标签页最新调整的 drawerWidth；全部字段由最新存档作为基线解析，不依赖本页旧表单。
        let merged;
        try {
          merged = await mergeImportedData({
            history: imported.history,
            bookmarks: imported.bookmarks,
            importedSettings: imported.settings,
            preserveKeys: ['drawerWidth']
          });
          if (!merged.settings) throw new Error('后台未返回已保存的设置。');
          settings = normalizeSettings(merged.settings);
          settingsBaseline = normalizeSettings(settings);
          settingsSaved = true;
        } catch (err) {
          settings = rollbackSettings;
          throw new Error(`导入未写入：${errorText(err, '保存失败')}`);
        }
        const reportParts: string[] = [];
        if (imported.report.schema === 'bili-ai-summary-config-v1') {
          const historyRejected = imported.report.historyRejected + merged.historyRejected;
          const bookmarksRejected = imported.report.bookmarksRejected + merged.bookmarksRejected;
          reportParts.push(
            `历史：实际恢复 ${merged.historyRestored} 条（新增 ${merged.historyAdded}、覆盖更新 ${merged.historyUpdated}），忽略无效 ${historyRejected} 条，容量淘汰 ${merged.historyEvicted} 条（其中导入 ${merged.historyImportedEvicted} 条），现存 ${merged.historyKept}/${MAX_HISTORY_ENTRIES} 条`
          );
          reportParts.push(
            `收藏：实际恢复 ${merged.bookmarksRestored} 条，忽略无效 ${bookmarksRejected} 条，已存在/重复忽略 ${merged.bookmarksDuplicatesIgnored} 条，容量淘汰 ${merged.bookmarksEvicted} 条（其中导入 ${merged.bookmarksImportedEvicted} 条），现存 ${merged.bookmarksKept}/${MAX_BOOKMARK_ENTRIES} 条`
          );
        }
        const extraTip = reportParts.length > 0 ? `。数据合并：${reportParts.join('；')}` : '';
        if (!access.granted) {
          setBanner(
            'error',
            `已导入 ${importedProfileCount} 组模型配置${extraTip}，但${formatHostAccessError('调用导入的接口', access)}`,
            12000
          );
        } else {
          setBanner(
            'success',
            `已成功导入 ${importedProfileCount} 组模型配置${extraTip}。`,
            8000
          );
        }
        render();
      } catch (err) {
        if (!settingsSaved) {
          settings = rollbackSettings ?? normalizeSettings(settingsBaseline);
          setBanner(
            'error',
            `导入失败，未写入任何配置或历史/收藏：${errorText(err, '请检查文件后重试。')}`,
            12000
          );
          render();
        } else {
          setBanner('error', `导入已写入，但后续处理失败：${errorText(err, '请重试。')}`, 12000);
        }
      } finally {
        importFileInput.value = '';
      }
    });

    container.querySelector('#test-btn')?.addEventListener('click', async () => {
      if (testing) return;
      syncFormToState();
      const profile = getCurrentProfile();
      const insecure = insecureEndpointReason(profile.baseUrl);
      if (insecure) {
        const error = `无法测试连接：${insecure}`;
        connectionResult = {
          ok: false,
          latencyMs: 0,
          error,
          checks: [{ id: 'config', label: '接口地址安全', status: 'fail', detail: insecure }],
          suggestedFixes: [
            '将 API Base URL 改为 https://；只有本机 localhost / 127.0.0.1 可以使用 http://。',
            '检查地址里是否混入了空格、API Key 或其他多余字符。'
          ]
        };
        setBanner('error', error, 10000);
        render();
        return;
      }
      connectionResult = null;
      const access = await requestHostAccess(modelAccessPatterns());
      if (!access.granted) {
        const error = formatHostAccessError(`测试 ${profile.model || '模型'} 连接`, access);
        connectionResult = {
          ok: false,
          latencyMs: 0,
          error,
          checks: [{ id: 'reachable', label: '接口访问权限', status: 'fail', detail: '尚未授权扩展访问该接口域名，测试请求未发出' }],
          suggestedFixes: [
            '再次点击「测试连接」，在浏览器弹出的域名权限提示中选择允许。',
            '若之前拒绝过，可在扩展的详细信息页或站点权限设置中重新允许访问该接口域名。',
            '确认 Base URL 的协议与域名填写正确，且没有多余的路径或空格。'
          ]
        };
        setBanner('error', error, 10000);
        render();
        return;
      }
      testing = true;
      connectionResult = null;
      setBanner('success', `正在测试连接到 ${profile.model || '目标模型'}…`);
      render();

      try {
        const result = (await chrome.runtime.sendMessage({
          type: 'TEST_CONNECTION',
          profile: {
            baseUrl: profile.baseUrl,
            apiKey: profile.apiKey,
            model: profile.model
          }
        })) as TestConnectionResult;
        connectionResult = result ?? null;

        if (result?.ok) {
          const wasOnboarded = settings.onboardingCompleted;
          settings.onboardingCompleted = true;
          try {
            await commitSettings();
            setBanner(
              'success',
              `连接成功（耗时 ${result.latencyMs}ms，模型返回：「${result.replyPreview ?? 'OK'}」），配置已自动保存${wasOnboarded ? '' : '，首次配置向导已完成'}！`
            );
          } catch (err) {
            settings.onboardingCompleted = wasOnboarded;
            setBanner(
              'error',
              `连接测试成功，但${errorText(err, '配置保存失败，请稍后重试。')}`,
              10000
            );
          }
        } else {
          setBanner('error', result?.error || '连接失败，请检查接口地址与密钥。');
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const error = `测试请求异常：${detail}`;
        connectionResult = {
          ok: false,
          latencyMs: 0,
          error,
          checks: [{ id: 'reachable', label: '后台测试请求', status: 'fail', detail }],
          suggestedFixes: [
            '打开扩展管理页确认扩展已启用且已重新加载，再回到本页重试。',
            '确认 Edge 浏览器与扩展后台通信正常；若刚更新过扩展，请刷新本设置页。'
          ]
        };
        setBanner('error', error);
      } finally {
        testing = false;
        render();
      }
    });
  };

  // 正在浏览器内下载离线 Whisper 模型时，防止误关或误刷新设置页中断下载
  window.addEventListener('beforeunload', (e) => {
    if (whisperDownloads.size > 0) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  render();
  // 其他标签页/弹窗更新设置后，同步非脏控件；本页尚未保存的脏字段继续保留，等待用最新基线合并提交。
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[SETTINGS_STORAGE_KEY]) return;
    const nextRaw = changes[SETTINGS_STORAGE_KEY].newValue;
    if (!nextRaw || typeof nextRaw !== 'object' || Array.isArray(nextRaw)) return;
    syncFormToState();
    const incoming = normalizeSettings(nextRaw);
    const dirty = getDirtySettingsPatch(settingsBaseline, settings);
    settingsBaseline = normalizeSettings(incoming);
    settings = normalizeSettings({ ...incoming, ...dirty });
    render();
  });
  if (mode === 'options' && window.location.hash === '#custom-templates-card') {
    const card = container.querySelector<HTMLElement>('#custom-templates-card');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
    }
  }
  if (mode === 'options' && settings.asr.presetId === 'local') {
    void inspectLocalWhisperModels({ silent: true });
  }
}
