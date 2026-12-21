import {
  disposeCachedWhisperPipeline,
  inspectBrowserWhisperModels,
  resolveWhisperSpec,
  transcribeAudioWithBrowserWhisper
} from '../shared/local-whisper';
import { base64ToUint8Array, encodeMonoWav16Bit } from '../shared/vad';
import type { RuntimeRequest, SubtitleSegment, TestConnectionResult } from '../shared/types';
import { recognizeSpritesWithOcr } from './ocr';

export interface OffscreenTranscribeResponse {
  ok: boolean;
  segments?: SubtitleSegment[];
  hasTimestamps?: boolean;
  device?: string;
  /** true 表示本次转写因收到取消请求而中止（不应当作错误提示给用户） */
  cancelled?: boolean;
  error?: string;
}

function isTrustedBackgroundSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  return sender.url === chrome.runtime.getURL('background.js');
}

/** 正在执行/排队中的本地 Whisper 转写请求：requestId → AbortController（供 OFFSCREEN_CANCEL_LOCAL_WHISPER 取消）。 */
const activeLocalWhisperRequests = new Map<string, AbortController>();

chrome.runtime.onMessage.addListener((rawMsg: unknown, sender, sendResponse) => {
  // 离屏文档只执行后台 service worker 的转写/测试/释放指令，不接收网页或其它上下文的消息。
  if (!isTrustedBackgroundSender(sender)) return false;
  const msg = rawMsg as RuntimeRequest;
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'OFFSCREEN_OCR_SPRITES' && msg.target === 'offscreen') {
    void recognizeSpritesWithOcr(msg.sprites).then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === 'OFFSCREEN_TRANSCRIBE_LOCAL_WHISPER' && msg.target === 'offscreen') {
    const requestController = new AbortController();
    const requestId = msg.requestId;
    activeLocalWhisperRequests.set(requestId, requestController);
    void (async (): Promise<OffscreenTranscribeResponse> => {
      try {
        const audioBytes = base64ToUint8Array(msg.audioBase64);
        const result = await transcribeAudioWithBrowserWhisper({
          audioBytes,
          model: msg.model,
          language: msg.language,
          mirrorMode: msg.whisperMirror,
          signal: requestController.signal,
          onStatus: (statusText) => {
            void chrome.runtime
              .sendMessage({
                type: 'LOCAL_WHISPER_STATUS_UPDATE',
                requestId: msg.requestId,
                message: statusText
              })
              .catch(() => {});
          }
        });
        return {
          ok: true,
          segments: result.segments,
          hasTimestamps: result.hasTimestamps,
          device: result.device
        };
      } catch (err) {
        if (requestController.signal.aborted) {
          return {
            ok: false,
            cancelled: true,
            error: '已取消本地 Whisper 转写。'
          };
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      } finally {
        if (activeLocalWhisperRequests.get(requestId) === requestController) {
          activeLocalWhisperRequests.delete(requestId);
        }
      }
    })().then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === 'OFFSCREEN_TEST_LOCAL_WHISPER' && msg.target === 'offscreen') {
    void (async (): Promise<TestConnectionResult> => {
      const startedAt = Date.now();
      try {
        const spec = resolveWhisperSpec(msg.model);
        const inspect = await inspectBrowserWhisperModels();
        const state = inspect.models.find((m) => m.specId === spec.id);
        if (!state?.installed) {
          return {
            ok: false,
            latencyMs: Date.now() - startedAt,
            error: `本地浏览器尚未缓存 ${spec.name}，请先点击上方「下载补齐」完成缓存后再测试。`
          };
        }

        // 用 0.6s 静音测试 WAV 做真实加载与推理探活
        const samples = new Float32Array(16000 * 0.6);
        const wavBytes = encodeMonoWav16Bit(samples, 16000);
        try {
          await transcribeAudioWithBrowserWhisper({
            audioBytes: wavBytes,
            model: spec.repoId,
            language: 'zh',
            mirrorMode: msg.whisperMirror
          });
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          // 静音测试未识别出人声属于预期正常情况，说明模型加载与推理链路全部就绪！
          if (!text.includes('未识别出有效人声')) {
            throw err;
          }
        }

        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          replyPreview: `浏览器内置 ${spec.name} 就绪 · ${inspect.deviceLabel} · 原生精确时间戳`
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    })().then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === 'OFFSCREEN_DISPOSE_LOCAL_WHISPER' && msg.target === 'offscreen') {
    void disposeCachedWhisperPipeline(msg.specId)
      .then((disposed) => sendResponse({ ok: true, disposed }))
      .catch(() => sendResponse({ ok: false, disposed: false }));
    return true;
  }

  // additive 协议：后台在用户取消 / 断开连接时通知 offscreen 中止对应转写（RuntimeRequest 联合类型待 index.ts 侧接线时补充）。
  if (
    (rawMsg as { type?: unknown }).type === 'OFFSCREEN_CANCEL_LOCAL_WHISPER' &&
    (rawMsg as { target?: unknown }).target === 'offscreen'
  ) {
    const requestId = (rawMsg as { requestId?: unknown }).requestId;
    const controller = typeof requestId === 'string' ? activeLocalWhisperRequests.get(requestId) : undefined;
    controller?.abort();
    sendResponse({ ok: true, cancelled: Boolean(controller) });
    return true;
  }

  return false;
});
