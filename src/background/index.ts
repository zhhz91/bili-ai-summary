import {
  isTimestampLessAsrModel,
  testAsrConnection,
  transcribeAudioBlob,
  transcribeVadSlices,
  type AsrTranscriptionResult
} from './asr';
import { uint8ArrayToBase64 } from '../shared/vad';
import {
  buildUserPromptFromContext,
  fetchCourseHdMp4Stream,
  fetchTopComments,
  fetchVideoAudioBlob,
  fetchVideoDanmaku,
  fetchVideoMeta,
  fetchVideoSubtitles,
  formatSubtitlesForPrompt,
  getBiliNavInfo
} from './bilibili';
import {
  buildChatTurnContent,
  generateCustomPromptTemplateWithModel,
  streamChatCompletion,
  streamChatMessages,
  testModelConnection,
  translateSubtitlesWithModel,
  type ChatMessageParam,
  type StreamSummaryResult
} from './llm';
import { TRUNCATED_OUTPUT_NOTICE } from '../shared/truncation';
import { streamWithContinuation } from './continuation';
import { isVisualEvidenceEligible } from '../shared/visual-evidence';
import {
  appendVisualEvidenceToPrompt,
  collectVisualEvidence,
  fetchStoryboardFramesForTargets
} from './visual-evidence';
import {
  buildBatchDigestSystemPrompt,
  buildChatSystemPrompt,
  buildCompareSummarySystemPrompt,
  buildHistoryQaSystemPrompt,
  buildQuickPreviewSystemPrompt,
  buildSeriesSummarySystemPrompt,
  buildSystemPrompt,
  resolveCustomPromptFromTemplates
} from '../shared/presets';
import { getSubtitlePrecision } from '../shared/classroom';
import { retrieveRelevantHistoryAndBookmarks } from '../shared/history-rag';
import {
  addBookmarkItem,
  clearBookmarks,
  clearHistory,
  deleteBookmarkItem,
  deleteHistoryEntry,
  getActiveProfile,
  isAsrConfigured,
  isProfileConfigured,
  loadBookmarks,
  loadHistory,
  loadSettings,
  mergeImportedData,
  patchSettings,
  recordUsageStats,
  resetUsageStats,
  saveSettingsPreserving,
  setStorageMutationLocalMode,
  updateBookmarkNote,
  upsertHistoryEntry
} from '../shared/storage';
import type {
  ClientPortMessage,
  RuntimeRequest,
  ServerPortMessage,
  SubtitleSegment,
  TestConnectionResult,
  TranslateSubtitlesResult,
  VideoContext
} from '../shared/types';

// 必须尽早开启：后台既是写入队列的执行者，也绝不能向自身发送 STORAGE_MUTATE。
setStorageMutationLocalMode();

let creatingOffscreenPromise: Promise<void> | null = null;
const localWhisperStatusListeners = new Map<string, (message: string) => void>();
const ALLOWED_BILI_CONTENT_ORIGINS = new Set([
  'https://www.bilibili.com',
  'https://search.bilibili.com',
  'https://space.bilibili.com',
  'https://t.bilibili.com'
]);

/** 只信任本扩展页面/后台与清单声明的 B 站内容脚本页面，不信任任意网页或其他扩展。 */
function isTrustedExtensionSender(sender: chrome.runtime.MessageSender | undefined): boolean {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  let url: URL;
  try {
    url = new URL(sender.url ?? '');
  } catch {
    return false;
  }
  if (url.origin === new URL(chrome.runtime.getURL('')).origin) return true;
  return Boolean(sender.tab) && ALLOWED_BILI_CONTENT_ORIGINS.has(url.origin);
}

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  if (typeof chrome.runtime.getContexts === 'function') {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  }

  if (creatingOffscreenPromise) {
    return creatingOffscreenPromise;
  }

  creatingOffscreenPromise = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.WORKERS],
        justification: '在浏览器沙箱内运行内置离线 Whisper（WebGPU / WASM）与本地音频重采样'
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('single offscreen document')) {
        throw err;
      }
    } finally {
      creatingOffscreenPromise = null;
    }
  })();

  return creatingOffscreenPromise;
}

async function cancelOffscreenLocalWhisper(
  requestId: string
): Promise<{ ok: boolean; cancelled: boolean }> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]
    });
    if (!contexts.length) return { ok: true, cancelled: false };
    return (
      (await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_CANCEL_LOCAL_WHISPER',
        target: 'offscreen',
        requestId
      })) ?? { ok: true, cancelled: false }
    );
  } catch {
    return { ok: false, cancelled: false };
  }
}

function createSafePoster(port: chrome.runtime.Port) {
  let disconnected = false;
  port.onDisconnect.addListener(() => {
    disconnected = true;
  });

  return {
    isDisconnected: () => disconnected,
    post: (msg: ServerPortMessage) => {
      if (disconnected) return;
      try {
        port.postMessage(msg);
      } catch {
        disconnected = true;
      }
    }
  };
}

function sendStreamDone(
  sender: ReturnType<typeof createSafePoster>,
  result: StreamSummaryResult & {
    continued?: boolean;
    continuations?: number;
    continuationNotice?: string;
  },
  appendTruncationNotice = false
): void {
  if (result.continuationNotice) {
    sender.post({ type: 'CHUNK', delta: result.continuationNotice });
  } else if (appendTruncationNotice && result.truncated) {
    sender.post({ type: 'CHUNK', delta: TRUNCATED_OUTPUT_NOTICE });
  }
  sender.post({
    type: 'DONE',
    usage: result.usage,
    durationMs: result.durationMs,
    finishReason: result.finishReason,
    truncated: result.truncated,
    incomplete: result.incomplete,
    ...(result.continued ? { continued: result.continued, continuations: result.continuations ?? 0 } : {}),
    ...(result.continuationNotice ? { continuationNotice: result.continuationNotice } : {})
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'bili-ai-summary') return;
  if (!isTrustedExtensionSender(port.sender)) return;

  const sender = createSafePoster(port);
  let activeController: AbortController | null = null;
  const pendingVad = new Map<
    string,
    {
      resolve: (payload: { slices: import('../shared/types').VadAudioSlice[]; fallbackPlain?: boolean }) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const VAD_RESULT_TIMEOUT_MS = 20_000;

  const abortCurrent = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    for (const [, waiter] of pendingVad) {
      clearTimeout(waiter.timer);
      waiter.reject(new DOMException('Aborted', 'AbortError'));
    }
    pendingVad.clear();
  };

  // 长视频总结/追问等待首字期间定期轻量保活 MV3 Service Worker，避免被浏览器休眠回收导致“后台连接意外中断”
  const keepAliveTimer = setInterval(() => {
    if (!activeController) return;
    try {
      void chrome.runtime.getPlatformInfo();
    } catch {
      // 忽略异常
    }
  }, 20_000);

  port.onDisconnect.addListener(() => {
    clearInterval(keepAliveTimer);
    abortCurrent();
  });

  port.onMessage.addListener((rawMsg: unknown) => {
    const msg = rawMsg as ClientPortMessage;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'VAD_SLICES_READY') {
      const waiter = pendingVad.get(msg.requestId);
      if (waiter) {
        clearTimeout(waiter.timer);
        pendingVad.delete(msg.requestId);
        waiter.resolve({ slices: msg.slices, fallbackPlain: msg.fallbackPlain });
      }
      return;
    }

    if (msg.type === 'ABORT') {
      abortCurrent();
      sender.post({ type: 'ERROR', code: 'ABORTED', message: '已停止生成。' });
      return;
    }

    if (msg.type === 'START_SUMMARY') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        let errorStage: 'video' | 'asr' | 'api' = 'video';
        try {
          const settings = await loadSettings();
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '尚未配置有效的 AI 模型接口（请填写 Base URL、模型名称及 API Key）。'
            });
            return;
          }

          sender.post({
            type: 'STATUS',
            phase: 'fetching_video',
            message: '正在读取哔哩哔哩视频信息…'
          });

          const [nav, viewResult] = await Promise.all([
            getBiliNavInfo(controller.signal),
            fetchVideoMeta(msg.video, controller.signal)
          ]);

          const { meta, pageTitles } = viewResult;
          const danmakuPromise = fetchVideoDanmaku(meta.cid, meta.duration, controller.signal);
          // 弹幕请求在早退/取消路径可能比 Promise.all 更早拒绝；预先观察避免 unhandledrejection。
          void danmakuPromise.catch(() => undefined);
          const crossCheckCommentsPromise = settings.enableCommentCrossCheck
            ? fetchTopComments(meta.aid, nav, controller.signal).catch(() => [])
            : Promise.resolve([]);
          const precision = getSubtitlePrecision(msg.mode);
          let context: VideoContext;

          if (msg.useAsr) {
            errorStage = 'asr';
            if (!isAsrConfigured(settings.asr)) {
              sender.post({
                type: 'ERROR',
                code: 'ASR_ERROR',
                message: '尚未启用或配置语音转文字（ASR）接口，请先前往「完整设置」完成配置。'
              });
              return;
            }

            sender.post({
              type: 'STATUS',
              phase: 'fetching_audio',
              message: '正在提取视频低码率音频流…'
            });

            const audio = await fetchVideoAudioBlob(meta, nav, controller.signal);
            const sizeMb = (audio.sizeBytes / (1024 * 1024)).toFixed(1);
            const isBrowserLocalWhisper =
              settings.asr.presetId === 'local' ||
              settings.asr.baseUrl.trim().toLowerCase().startsWith('browser://');

            let asrRes: AsrTranscriptionResult | null = null;
            let localWhisperDeviceLabel = '';
            const shouldTryLocalVad =
              !isBrowserLocalWhisper &&
              settings.asr.enableVadTimestamps &&
              isTimestampLessAsrModel(settings.asr.model) &&
              audio.sizeBytes <= 18 * 1024 * 1024;

            if (isBrowserLocalWhisper) {
              sender.post({
                type: 'STATUS',
                phase: 'transcribing_audio',
                message: `音频提取完成（${sizeMb}MB），正在唤醒浏览器内置离线 Whisper 引擎…`
              });

              await ensureOffscreenDocument();
              const audioBytes = new Uint8Array(await audio.blob.arrayBuffer());
              const requestId = `lw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
              if (controller.signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }
              const onLocalWhisperAbort = () => {
                void cancelOffscreenLocalWhisper(requestId);
              };
              controller.signal.addEventListener('abort', onLocalWhisperAbort, { once: true });

              localWhisperStatusListeners.set(requestId, (statusMsg) => {
                if (controller.signal.aborted) return;
                sender.post({
                  type: 'STATUS',
                  phase: 'transcribing_audio',
                  message: statusMsg
                });
              });

              try {
                const offscreenRes = (await chrome.runtime.sendMessage({
                  type: 'OFFSCREEN_TRANSCRIBE_LOCAL_WHISPER',
                  target: 'offscreen',
                  requestId,
                  audioBase64: uint8ArrayToBase64(audioBytes),
                  mimeType: 'audio/mp4',
                  model: settings.asr.model || 'onnx-community/whisper-small',
                  language: settings.asr.language || '',
                  whisperMirror: settings.asr.whisperMirror || 'mirror'
                })) as {
                  ok: boolean;
                  segments?: SubtitleSegment[];
                  hasTimestamps?: boolean;
                  device?: string;
                  error?: string;
                };

                if (controller.signal.aborted) {
                  throw new DOMException('Aborted', 'AbortError');
                }
                if (!offscreenRes?.ok || !offscreenRes.segments?.length) {
                  throw new Error(
                    `语音转写失败（浏览器内置 Whisper）：${offscreenRes?.error || '未返回有效转写结果'}`
                  );
                }
                localWhisperDeviceLabel = offscreenRes.device || '离线模式';
                asrRes = {
                  segments: offscreenRes.segments,
                  hasTimestamps: Boolean(offscreenRes.hasTimestamps)
                };
              } finally {
                controller.signal.removeEventListener('abort', onLocalWhisperAbort);
                localWhisperStatusListeners.delete(requestId);
              }
            }

            if (shouldTryLocalVad) {
              sender.post({
                type: 'STATUS',
                phase: 'transcribing_audio',
                message: `音频提取完成（${sizeMb}MB），正在本地静音切片对齐精确时间戳…`
              });

              let sliceTranscriptionStarted = false;
              try {
                const audioBytes = new Uint8Array(await audio.blob.arrayBuffer());
                const requestId = `vad-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

                const vadResult = await new Promise<{
                  slices: import('../shared/types').VadAudioSlice[];
                  fallbackPlain?: boolean;
                }>((resolve, reject) => {
                  const timer = setTimeout(() => {
                    if (!pendingVad.delete(requestId)) return;
                    reject(new Error('本地 VAD 静音切片超时，已自动改用整段语音转写。'));
                  }, VAD_RESULT_TIMEOUT_MS);
                  pendingVad.set(requestId, { resolve, reject, timer });
                  sender.post({
                    type: 'NEED_LOCAL_VAD',
                    requestId,
                    audioBase64: uint8ArrayToBase64(audioBytes),
                    mimeType: 'audio/mp4',
                    duration: meta.duration
                  });
                });

                if (!vadResult.fallbackPlain && vadResult.slices.length > 0) {
                  sender.post({
                    type: 'STATUS',
                    phase: 'transcribing_audio',
                    message: `已检测出 ${vadResult.slices.length} 段人声切片，正在调用 ${settings.asr.model} 识别…`
                  });

                  sliceTranscriptionStarted = true;
                  asrRes = await transcribeVadSlices(
                    settings.asr,
                    vadResult.slices,
                    controller.signal,
                    (done, total) => {
                      sender.post({
                        type: 'STATUS',
                        phase: 'transcribing_audio',
                        message: `正在并发语音转写（${done}/${total} 段）…`
                      });
                    }
                  );
                }
              } catch (err) {
                if (controller.signal.aborted) throw err;
                // 仅本地切片/超时失败可回退整段转写；已经发出的云端 ASR 请求出错必须原样报告。
                if (sliceTranscriptionStarted) throw err;
              }
            }

            if (!asrRes) {
              sender.post({
                type: 'STATUS',
                phase: 'transcribing_audio',
                message: `音频提取完成（${sizeMb}MB），正在调用 ${settings.asr.model} 转写语音…`
              });
              asrRes = await transcribeAudioBlob(settings.asr, audio.blob, controller.signal);
            }

            void recordUsageStats({ kind: 'asr' });

            let formattedText = '';
            let truncated = false;
            if (asrRes.hasTimestamps) {
              const formatted = formatSubtitlesForPrompt(
                asrRes.segments,
                settings.maxContentChars,
                precision
              );
              formattedText = formatted.text;
              truncated = formatted.truncated;
            } else {
              const plain = asrRes.segments.map((s) => s.content).join('\n');
              truncated = plain.length > settings.maxContentChars;
              formattedText = truncated ? plain.slice(0, settings.maxContentChars) : plain;
            }

            context = {
              ...meta,
              source: 'asr',
              hasTimestamps: asrRes.hasTimestamps,
              subtitleLang: settings.asr.language || 'auto',
              subtitleLangDoc: asrRes.hasTimestamps
                ? isBrowserLocalWhisper
                  ? `离线 Whisper · ${localWhisperDeviceLabel}`
                  : shouldTryLocalVad
                    ? 'ASR + VAD 精确时间轴'
                    : 'ASR 语音转写'
                : 'ASR 纯文本（无时间轴）',
              subtitleCount: asrRes.segments.length,
              subtitles: asrRes.segments,
              comments: [],
              truncated,
              isLoggedIn: nav.isLogin,
              formattedContent: formattedText
            };
          } else {
            sender.post({
              type: 'STATUS',
              phase: 'fetching_subtitle',
              message: '正在提取视频 CC / AI 字幕…'
            });

            const subResult = await fetchVideoSubtitles(meta, nav, controller.signal);

            if (subResult.subtitles.length > 0) {
              const formatted = formatSubtitlesForPrompt(
                subResult.subtitles,
                settings.maxContentChars,
                precision
              );
              context = {
                ...meta,
                source: 'subtitle',
                subtitleLang: subResult.lang,
                subtitleLangDoc: subResult.langDoc,
                subtitleCount: subResult.subtitles.length,
                subtitles: subResult.subtitles,
                comments: [],
                truncated: formatted.truncated,
                isLoggedIn: nav.isLogin,
                formattedContent: formatted.text
              };
            } else {
              const shouldFallback = msg.allowFallback || settings.autoFallbackWithoutSubtitle;
              if (!shouldFallback) {
                const asrReady = isAsrConfigured(settings.asr);
                const reason = subResult.hasLockedTracksWithoutLogin
                  ? '检测到该视频存在字幕轨道，但 B 站限制未登录用户读取字幕。登录 B 站后刷新页面即可提取字幕，或直接使用降级/语音转写总结。'
                  : !nav.isLogin
                    ? '未获取到该视频字幕（当前未登录 B 站账号，B 站会隐藏大部分 AI 字幕）。建议登录 B 站后重试，或选择降级/语音转写总结。'
                    : '该视频暂未提供 CC 或 AI 字幕（可能是刚发布尚未生成、纯音乐/纯画面或 UP 主未开启）。你可以选择使用「标题 + 简介 + 热门评论」降级总结，或提取音频进行语音转文字。';

                sender.post({
                  type: 'NEED_FALLBACK_CONFIRM',
                  videoMeta: meta,
                  isLoggedIn: nav.isLogin,
                  asrConfigured: asrReady,
                  reason
                });
                return;
              }

              sender.post({
                type: 'STATUS',
                phase: 'fetching_comments',
                message: '未找到字幕，正在拉取高赞热门评论用于降级总结…'
              });

              const comments = await fetchTopComments(meta.aid, nav, controller.signal);
              context = {
                ...meta,
                source: 'fallback',
                subtitleCount: 0,
                subtitles: [],
                comments,
                truncated: false,
                isLoggedIn: nav.isLogin,
                formattedContent: ''
              };
            }
          }

          const [danmaku, crossComments] = await Promise.all([
            danmakuPromise,
            crossCheckCommentsPromise
          ]);
          if (danmaku) {
            context.danmaku = danmaku;
          }
          if (
            (context.source === 'subtitle' || context.source === 'asr') &&
            crossComments.length > 0
          ) {
            context.comments = crossComments;
          }

          const effectivePresetId = msg.customPromptPresetId ?? settings.customPromptPresetId;
          if (
            msg.mode === 'custom' &&
            !resolveCustomPromptFromTemplates(
              settings.customTemplates,
              effectivePresetId,
              settings.customPrompt
            ).trim()
          ) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '尚未创建自定义模板。请前往扩展设置点击「制作模板（AI 生成）」创建后再使用自定义模式。'
            });
            return;
          }
          if (
            settings.enableVisualEvidence &&
            isVisualEvidenceEligible(msg.mode, effectivePresetId) &&
            (context.source === 'subtitle' || context.source === 'asr') &&
            context.subtitles.length > 0
          ) {
            sender.post({
              type: 'STATUS',
              phase: 'generating',
              message: '正在识别视频关键帧中的画面文字（本地 OCR，仅取少量关键帧）…'
            });
            await ensureOffscreenDocument();
            const visual = await collectVisualEvidence(
              context,
              controller.signal,
              (message) =>
                chrome.runtime.sendMessage(message) as Promise<import('../shared/types').OffscreenOcrResult>
            );
            if (visual.items.length > 0) context.visualEvidence = visual.items;
            if (visual.note) context.visualEvidenceNote = visual.note;
          }

          const modelLabel = profile.name?.trim()
            ? `${profile.name} · ${profile.model}`
            : profile.model;

          sender.post({
            type: 'CONTEXT_READY',
            context,
            modelLabel
          });

          sender.post({
            type: 'STATUS',
            phase: 'generating',
            message: `正在调用 ${profile.model} 生成总结…`
          });
          errorStage = 'api';

          const systemPrompt = buildSystemPrompt(
            msg.mode,
            context.source,
            settings.customPrompt,
            {
              detectSponsor: settings.detectSponsorSegments,
              hasTimestamps: context.hasTimestamps !== false,
              hasCommentsCrossCheck:
                settings.enableCommentCrossCheck && context.comments.length > 0,
              hasVisualEvidence: Boolean(context.visualEvidence?.length)
            },
            effectivePresetId,
            settings.customTemplates
          );
          const userPrompt = appendVisualEvidenceToPrompt(
            buildUserPromptFromContext(context, pageTitles),
            context.visualEvidence
          );

          const result = await streamWithContinuation({
            profile,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt }
            ],
            signal: controller.signal,
            autoEnabled: settings.continuationMode === 'auto',
            maxContinuations: settings.maxContinuations,
            onThinking: () => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `${profile.model} 正在深度思考中，请稍候…`
              });
            },
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            },
            onContinuationStart: (index, max) => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `回答达到单次输出上限，正在自动续写（${index}/${max}）…`
              });
            }
          });

          void recordUsageStats({ kind: 'summary', usage: result.usage });

          sendStreamDone(sender, result, true);
        } catch (err) {
          if (controller.signal.aborted) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          sender.post({
            type: 'ERROR',
            code: errorStage === 'asr' ? 'ASR_ERROR' : errorStage === 'video' ? 'VIDEO_ERROR' : 'API_ERROR',
            message
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
          // 早退（ASR 未配置、等待降级确认）以及正常完成后清理仍在飞的弹幕/评论请求。
          if (!controller.signal.aborted) {
            controller.abort();
          }
        }
      })();
      return;
    }

    if (msg.type === 'START_CHAT') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        try {
          const settings = await loadSettings();
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '请先配置有效的 AI 模型接口后再追问。'
            });
            return;
          }

          // 若上下文来自历史恢复且没有格式化字幕，按标准格式现算
          const contextForPrompt = { ...msg.context };
          if (
            (contextForPrompt.source === 'subtitle' || contextForPrompt.source === 'asr') &&
            !contextForPrompt.formattedContent &&
            contextForPrompt.subtitles.length > 0
          ) {
            const fmt = formatSubtitlesForPrompt(
              contextForPrompt.subtitles,
              settings.maxContentChars,
              'second'
            );
            contextForPrompt.formattedContent = fmt.text;
          }

          const baseMaterial = buildUserPromptFromContext(contextForPrompt);
          const recentHistory = msg.history.slice(-8);
          // 仅保留最近 1 轮含图片的历史提问以控制 Token 开销与多模态单次图片上限
          let lastHistoryImageIdx = -1;
          for (let i = recentHistory.length - 1; i >= 0; i -= 1) {
            const turn = recentHistory[i];
            if (turn.role === 'user' && Array.isArray(turn.images) && turn.images.length > 0) {
              lastHistoryImageIdx = i;
              break;
            }
          }

          const messages: ChatMessageParam[] = [
            {
              role: 'system',
              content: buildChatSystemPrompt(
                contextForPrompt.source,
                contextForPrompt.hasTimestamps !== false
              )
            },
            {
              role: 'user',
              content: `以下是当前视频的完整背景资料：\n\n${baseMaterial}`
            },
            {
              role: 'assistant',
              content: msg.summaryMarkdown
                ? `我已阅读完毕并整理了如下视频总结：\n\n${msg.summaryMarkdown}`
                : '我已阅读完该视频资料，请问你有哪些具体想了解的问题？'
            },
            ...recentHistory.map((turn, idx) => ({
              role: turn.role,
              content:
                turn.role === 'user' && idx === lastHistoryImageIdx
                  ? buildChatTurnContent(turn.content, turn.images)
                  : turn.content
            })),
            { role: 'user', content: buildChatTurnContent(msg.question, msg.images) }
          ];

          const result = await streamChatMessages({
            profile,
            messages,
            signal: controller.signal,
            onThinking: () => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `${profile.model} 正在思考回答…`
              });
            },
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            }
          });

          void recordUsageStats({ kind: 'chat', usage: result.usage });

          sendStreamDone(sender, result);
        } catch (err) {
          if (controller.signal.aborted) return;
          sender.post({
            type: 'ERROR',
            code: 'API_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      })();
      return;
    }

    if (msg.type === 'START_SERIES_SUMMARY') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        try {
          const settings = await loadSettings();
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '请先配置有效的 AI 模型接口。'
            });
            return;
          }

          const mergedMaterial = msg.entries
            .sort((a, b) => a.page - b.page)
            .map(
              (item) =>
                `### P${item.page} ${item.partTitle}\n\n${item.markdown.slice(0, 3500)}`
            )
            .join('\n\n---\n\n');

          const result = await streamChatCompletion({
            profile,
            systemPrompt: buildSeriesSummarySystemPrompt(),
            userPrompt: `系列标题：${msg.videoTitle}\nUP 主：${msg.ownerName}\n已汇总分 P 数：${msg.entries.length}\n\n${mergedMaterial}`,
            signal: controller.signal,
            onThinking: () => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `${profile.model} 正在汇总思考系列总纲，请稍候…`
              });
            },
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            }
          });

          void recordUsageStats({ kind: 'summary', usage: result.usage });
          sendStreamDone(sender, result, true);
        } catch (err) {
          if (controller.signal.aborted) return;
          sender.post({
            type: 'ERROR',
            code: 'API_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      })();
      return;
    }

    if (msg.type === 'START_COMPARE_SUMMARY') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        try {
          const settings = await loadSettings();
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '请先配置有效的 AI 模型接口。'
            });
            return;
          }

          const mergedMaterial = msg.entries
            .map(
              (item, idx) =>
                `### 对比对象 ${idx + 1}：${item.title}\nUP 主：${item.ownerName} | 时长：${Math.round(item.duration / 60)}分${item.duration % 60}秒 | 链接：${item.url}\n\n${item.markdown.slice(0, 3200)}`
            )
            .join('\n\n---\n\n');

          const result = await streamChatCompletion({
            profile,
            systemPrompt: buildCompareSummarySystemPrompt(),
            userPrompt: `共对比 ${msg.entries.length} 个视频：\n\n${mergedMaterial}`,
            signal: controller.signal,
            onThinking: () => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `${profile.model} 正在深度对比中，请稍候…`
              });
            },
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            }
          });

          void recordUsageStats({ kind: 'summary', usage: result.usage });
          sendStreamDone(sender, result, true);
        } catch (err) {
          if (controller.signal.aborted) return;
          sender.post({
            type: 'ERROR',
            code: 'API_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      })();
      return;
    }

    if (msg.type === 'START_HISTORY_QA') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        try {
          const [settings, historyList, bookmarksList] = await Promise.all([
            loadSettings(),
            loadHistory(),
            loadBookmarks()
          ]);
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '请先配置有效的 AI 模型接口后再使用跨视频历史问答。'
            });
            return;
          }

          if (historyList.length === 0 && bookmarksList.length === 0) {
            sender.post({
              type: 'ERROR',
              code: 'VIDEO_ERROR',
              message: '本地还没有保存任何历史总结或知识库收藏，请先总结几个视频后再来提问。'
            });
            return;
          }

          const retrieved = retrieveRelevantHistoryAndBookmarks(
            msg.question,
            historyList,
            bookmarksList,
            { maxHistory: 7, maxBookmarks: 8, maxChars: Math.min(settings.maxContentChars, 26000) }
          );

          sender.post({
            type: 'HISTORY_QA_SOURCES',
            sources: retrieved.matchedHistory.map((h) => ({
              key: h.key,
              title: h.title,
              ownerName: h.ownerName,
              url: h.url
            }))
          });

          sender.post({
            type: 'STATUS',
            phase: 'generating',
            message: `已从本地知识库检索到 ${retrieved.matchedHistory.length} 篇相关视频${retrieved.matchedBookmarks.length > 0 ? `与 ${retrieved.matchedBookmarks.length} 条批注` : ''}，正在生成回答…`
          });

          const recentTurns = msg.history.slice(-6).map((t) => ({
            role: t.role,
            content: t.content
          }));

          const messages: ChatMessageParam[] = [
            { role: 'system', content: buildHistoryQaSystemPrompt() },
            {
              role: 'user',
              content: `以下是我本地 B 站历史视频笔记与收藏批注中检索到的相关参考资料：\n\n${retrieved.contextPrompt}`
            },
            {
              role: 'assistant',
              content: '我已阅读完毕上述历史视频笔记与收藏批注，请提出你的跨视频问题。'
            },
            ...recentTurns,
            { role: 'user', content: msg.question }
          ];

          const result = await streamChatMessages({
            profile,
            messages,
            signal: controller.signal,
            onThinking: () => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `${profile.model} 正在综合思考你的历史视频记录…`
              });
            },
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            }
          });

          void recordUsageStats({ kind: 'chat', usage: result.usage });
          sendStreamDone(sender, result);
        } catch (err) {
          if (controller.signal.aborted) return;
          sender.post({
            type: 'ERROR',
            code: 'API_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      })();
      return;
    }

    if (msg.type === 'START_QUICK_PREVIEW') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        try {
          const settings = await loadSettings();
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '请先在扩展设置中配置 AI 模型后再使用防标题党速览。'
            });
            return;
          }

          sender.post({
            type: 'STATUS',
            phase: 'fetching_video',
            message: '正在读取视频字幕与热评…'
          });

          const [nav, viewResult] = await Promise.all([
            getBiliNavInfo(controller.signal),
            fetchVideoMeta(msg.video, controller.signal)
          ]);
          const { meta } = viewResult;
          const [subRes, comments] = await Promise.all([
            fetchVideoSubtitles(meta, nav, controller.signal).catch(() => ({
              subtitles: [] as SubtitleSegment[],
              hasLockedTracksWithoutLogin: false
            })),
            fetchTopComments(meta.aid, nav, controller.signal).catch(() => [])
          ]);

          const formattedSub =
            subRes.subtitles.length > 0
              ? formatSubtitlesForPrompt(subRes.subtitles, 6500, 'segment').text
              : '';

          const previewMaterialParts = [
            `视频标题：${meta.title || msg.titleHint || ''}`,
            `UP 主：${meta.ownerName || msg.ownerHint || ''}`,
            `时长：${Math.floor(meta.duration / 60)}分${meta.duration % 60}秒`,
            meta.desc ? `简介：${meta.desc.slice(0, 400)}` : '',
            formattedSub
              ? `字幕节选：\n${formattedSub}`
              : '（无可用字幕，请主要依据标题、简介与高赞评论做客观防标题党判断）',
            comments.length > 0
              ? `高赞热评：\n${comments
                  .slice(0, 8)
                  .map((c, i) => `${i + 1}. ${c.isTop ? '[置顶]' : ''}${c.author}(${c.likes}赞): ${c.content}`)
                  .join('\n')}`
              : ''
          ].filter(Boolean);

          sender.post({
            type: 'STATUS',
            phase: 'generating',
            message: `正在用 ${profile.model} 极速鉴定内容含金量…`
          });

          const result = await streamChatCompletion({
            profile,
            systemPrompt: buildQuickPreviewSystemPrompt(),
            userPrompt: previewMaterialParts.join('\n\n'),
            signal: controller.signal,
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            }
          });

          void recordUsageStats({ kind: 'summary', usage: result.usage });
          sendStreamDone(sender, result, true);
        } catch (err) {
          if (controller.signal.aborted) return;
          sender.post({
            type: 'ERROR',
            code: 'API_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      })();
      return;
    }

    if (msg.type === 'START_BATCH_DIGEST') {
      abortCurrent();
      const controller = new AbortController();
      activeController = controller;

      void (async () => {
        try {
          const settings = await loadSettings();
          const profile = getActiveProfile(settings, msg.profileId);

          if (!isProfileConfigured(profile)) {
            sender.post({
              type: 'ERROR',
              code: 'NO_CONFIG',
              message: '请先在扩展设置中配置 AI 模型后再生成清库存速读日报。'
            });
            return;
          }

          const targets = msg.videos.slice(0, 10);
          if (targets.length < 2) {
            sender.post({
              type: 'ERROR',
              code: 'VIDEO_ERROR',
              message: '请至少选择 2 个视频进行批量速读。'
            });
            return;
          }

          const nav = await getBiliNavInfo(controller.signal);
          const perVideoMaxChars = Math.max(1800, Math.floor(24000 / targets.length));
          const materialBlocks: string[] = [];

          for (let i = 0; i < targets.length; i++) {
            if (controller.signal.aborted) return;
            const item = targets[i];
            sender.post({
              type: 'STATUS',
              phase: 'fetching_video',
              message: `正在温和限速读取第 ${i + 1}/${targets.length} 个视频：《${item.title.slice(0, 22)}》…`
            });

            try {
              const { meta } = await fetchVideoMeta(item.video, controller.signal);
              const subRes = await fetchVideoSubtitles(meta, nav, controller.signal).catch(() => ({
                subtitles: [] as SubtitleSegment[],
                hasLockedTracksWithoutLogin: false
              }));
              const comments = await fetchTopComments(meta.aid, nav, controller.signal).catch(() => []);

              const subText =
                subRes.subtitles.length > 0
                  ? formatSubtitlesForPrompt(subRes.subtitles, perVideoMaxChars, 'segment').text
                  : '';
              const commentText =
                comments.length > 0
                  ? comments
                      .slice(0, 5)
                      .map((c) => `- ${c.author}(${c.likes}赞): ${c.content}`)
                      .join('\n')
                  : '';

              materialBlocks.push(
                [
                  `### 视频 ${i + 1}：${meta.title || item.title}`,
                  `UP 主：${meta.ownerName || item.ownerName} | 时长：${Math.floor(meta.duration / 60)}分${meta.duration % 60}秒 | 链接：${item.url}`,
                  meta.desc ? `简介：${meta.desc.slice(0, 260)}` : '',
                  subText ? `字幕摘要素材：\n${subText}` : '（无字幕，参考简介与高赞热评）',
                  commentText ? `热门评论：\n${commentText}` : ''
                ]
                  .filter(Boolean)
                  .join('\n')
              );
            } catch (err) {
              materialBlocks.push(
                `### 视频 ${i + 1}：${item.title}\nUP 主：${item.ownerName} | 链接：${item.url}\n（读取失败：${err instanceof Error ? err.message : String(err)}）`
              );
            }

            // 每次请求间隔 400ms 避免触发 B 站接口频控
            if (i < targets.length - 1) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, 400);
                controller.signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    reject(new DOMException('Aborted', 'AbortError'));
                  },
                  { once: true }
                );
              });
            }
          }

          sender.post({
            type: 'STATUS',
            phase: 'generating',
            message: `已收集完毕 ${targets.length} 个视频素材，正在用 ${profile.model} 生成清库存日报…`
          });

          const result = await streamChatCompletion({
            profile,
            systemPrompt: buildBatchDigestSystemPrompt(),
            userPrompt: `共选取 ${targets.length} 个待看/收藏视频：\n\n${materialBlocks.join('\n\n---\n\n')}`,
            signal: controller.signal,
            onThinking: () => {
              sender.post({
                type: 'STATUS',
                phase: 'generating',
                message: `${profile.model} 正在综合分析这 ${targets.length} 个视频的含金量…`
              });
            },
            onDelta: (delta) => {
              sender.post({ type: 'CHUNK', delta });
            }
          });

          void recordUsageStats({ kind: 'summary', usage: result.usage });
          sendStreamDone(sender, result, true);
        } catch (err) {
          if (controller.signal.aborted) return;
          sender.post({
            type: 'ERROR',
            code: 'API_ERROR',
            message: err instanceof Error ? err.message : String(err)
          });
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      })();
    }
  });
});

chrome.runtime.onMessage.addListener((rawRequest: unknown, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender)) return false;
  const req = rawRequest as RuntimeRequest;
  if (!req || typeof req !== 'object') return false;

  if (req.type === 'TEST_CONNECTION') {
    void testModelConnection(req.profile).then((result) => sendResponse(result));
    return true;
  }

  if (req.type === 'LOCAL_WHISPER_STATUS_UPDATE') {
    const listener = localWhisperStatusListeners.get(req.requestId);
    if (listener) {
      listener(req.message);
    }
    return false;
  }

  if (req.type === 'TEST_ASR_CONNECTION') {
    const isBrowserLocal =
      req.asr.presetId === 'local' ||
      req.asr.baseUrl.trim().toLowerCase().startsWith('browser://');
    if (isBrowserLocal) {
      void (async (): Promise<TestConnectionResult> => {
        try {
          await ensureOffscreenDocument();
          const res = (await chrome.runtime.sendMessage({
            type: 'OFFSCREEN_TEST_LOCAL_WHISPER',
            target: 'offscreen',
            model: req.asr.model || 'onnx-community/whisper-small',
            whisperMirror: req.asr.whisperMirror || 'mirror'
          })) as TestConnectionResult;
          return res ?? { ok: false, latencyMs: 0, error: '离线 Whisper 引擎未响应。' };
        } catch (err) {
          return {
            ok: false,
            latencyMs: 0,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      })().then((result) => sendResponse(result));
      return true;
    }

    void testAsrConnection(req.asr).then((result) => sendResponse(result));
    return true;
  }

  if (req.type === 'DISPOSE_LOCAL_WHISPER_PIPELINE') {
    void (async () => {
      try {
        const offscreenUrl = chrome.runtime.getURL('offscreen.html');
        if (typeof chrome.runtime.getContexts === 'function') {
          const existing = await chrome.runtime.getContexts({
            contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
            documentUrls: [offscreenUrl]
          });
          if (existing.length === 0) {
            return { ok: true, disposed: false };
          }
        }
        return await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_DISPOSE_LOCAL_WHISPER',
          target: 'offscreen',
          specId: req.specId
        });
      } catch {
        return { ok: false, disposed: false };
      }
    })().then((result) => sendResponse(result));
    return true;
  }

  if (req.type === 'OPEN_OPTIONS') {
    if (req.section === 'custom-templates') {
      const targetUrl = chrome.runtime.getURL('options.html#custom-templates-card');
      void chrome.tabs.create({ url: targetUrl });
    } else {
      void chrome.runtime.openOptionsPage();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (req.type === 'GENERATE_CUSTOM_TEMPLATE') {
    void (async () => {
      try {
        const settings = await loadSettings();
        const profile = getActiveProfile(settings, req.profileId);
        if (!isProfileConfigured(profile)) {
          sendResponse({
            ok: false,
            error: '请先在上方配置并保存可用的 AI 模型（Base URL / API Key / 模型名），再用 AI 制作模板。'
          });
          return;
        }
        const result = await generateCustomPromptTemplateWithModel(profile, req.idea);
        sendResponse(result);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    })();
    return true;
  }

  if (req.type === 'GET_SETTINGS') {
    void loadSettings().then((settings) => sendResponse(settings));
    return true;
  }

  if (req.type === 'STORAGE_MUTATE') {
    // 仅接受本扩展自己的页面 / content script；网页本身没有 runtime.sendMessage 权限。
    if (sender.id !== chrome.runtime.id || typeof req.action !== 'string') {
      sendResponse({ ok: false, error: '拒绝未授权的存储写入。' });
      return false;
    }
    void (async () => {
      try {
        const p = req.payload ?? {};
        let result: unknown;
        switch (req.action) {
          case 'settings.patch':
            result = await patchSettings(
              p.patch as Parameters<typeof patchSettings>[0],
              (p.preserveKeys as Array<'drawerWidth'>) ?? []
            );
            break;
          case 'settings.savePreserving':
            result = await saveSettingsPreserving(
              p.candidate as Parameters<typeof saveSettingsPreserving>[0],
              (p.preserveKeys as Array<'drawerWidth'>) ?? []
            );
            break;
          case 'history.upsert':
            result = await upsertHistoryEntry(
              p.entry as Parameters<typeof upsertHistoryEntry>[0]
            );
            break;
          case 'history.delete':
            result = await deleteHistoryEntry(String(p.key ?? ''));
            break;
          case 'history.clear':
            await clearHistory();
            result = { ok: true };
            break;
          case 'bookmarks.add':
            result = await addBookmarkItem(p.item as Parameters<typeof addBookmarkItem>[0]);
            break;
          case 'bookmarks.updateNote':
            result = await updateBookmarkNote(String(p.id ?? ''), String(p.note ?? ''));
            break;
          case 'bookmarks.delete':
            result = await deleteBookmarkItem(String(p.id ?? ''));
            break;
          case 'bookmarks.clear':
            await clearBookmarks();
            result = { ok: true };
            break;
          case 'stats.record':
            result = await recordUsageStats(
              p.delta as Parameters<typeof recordUsageStats>[0]
            );
            break;
          case 'stats.reset':
            result = await resetUsageStats();
            break;
          case 'data.merge':
            result = await mergeImportedData(
              p.data as Parameters<typeof mergeImportedData>[0]
            );
            break;
          default:
            throw new Error(`未知的存储操作：${req.action}`);
        }
        sendResponse({ ok: true, result });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (req.type === 'FETCH_COURSE_STORYBOARD_FRAMES') {
    if (sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '拒绝未授权的关键帧请求。' });
      return false;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    void fetchStoryboardFramesForTargets(req.bvid, req.cid, req.targets, ctrl.signal)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      )
      .finally(() => clearTimeout(timer));
    return true;
  }

  if (req.type === 'FETCH_COURSE_HD_STREAM') {
    if (sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '拒绝未授权的高清截帧流请求。' });
      return false;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    void fetchCourseHdMp4Stream(
      { bvid: req.bvid, cid: req.cid, epId: req.epId, page: req.page },
      ctrl.signal
    )
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      )
      .finally(() => clearTimeout(timer));
    return true;
  }

  if (req.type === 'TRANSLATE_SUBTITLES') {
    void (async (): Promise<TranslateSubtitlesResult> => {
      try {
        const settings = await loadSettings();
        const profile = getActiveProfile(settings, req.profileId);
        if (!isProfileConfigured(profile)) {
          return { ok: false, error: '请先配置有效的 AI 模型接口后再翻译字幕。' };
        }
        const res = await translateSubtitlesWithModel(profile, req.subtitles);
        void recordUsageStats({ kind: 'translation', usage: res.usage });
        return { ok: true, translations: res.translations };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    })().then((result) => sendResponse(result));
    return true;
  }

  return false;
});
