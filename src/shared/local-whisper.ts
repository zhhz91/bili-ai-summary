import {
  env,
  pipeline,
  InterruptableStoppingCriteria,
  type AutomaticSpeechRecognitionPipeline
} from '@huggingface/transformers';
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import { LOCAL_WHISPER_MODELS } from './presets';
import type {
  LocalWhisperDownloadProgress,
  LocalWhisperInspectResult,
  LocalWhisperModelState,
  SubtitleSegment,
  WhisperMirrorMode,
  WhisperModelSpec
} from './types';

export const TRANSFORMERS_CACHE_NAME = 'transformers-cache';

export function getWhisperRemoteHost(mode: WhisperMirrorMode = 'mirror'): string {
  return mode === 'official' ? 'https://huggingface.co' : 'https://hf-mirror.com';
}

export function resolveWhisperSpec(rawModel?: string): WhisperModelSpec {
  const norm = (rawModel || '').trim().toLowerCase();
  if (norm) {
    for (const spec of LOCAL_WHISPER_MODELS) {
      if (spec.id === norm || spec.repoId.toLowerCase() === norm) {
        return spec;
      }
      if (spec.aliases.some((alias) => alias.toLowerCase() === norm)) {
        return spec;
      }
    }
    if (norm.includes('turbo')) {
      return LOCAL_WHISPER_MODELS.find((s) => s.id === 'large-v3-turbo') ?? LOCAL_WHISPER_MODELS[2];
    }
    if (norm.includes('medium')) {
      return LOCAL_WHISPER_MODELS.find((s) => s.id === 'medium') ?? LOCAL_WHISPER_MODELS[2];
    }
    if (norm.includes('small')) {
      return LOCAL_WHISPER_MODELS.find((s) => s.id === 'small') ?? LOCAL_WHISPER_MODELS[2];
    }
    if (norm.includes('base')) {
      return LOCAL_WHISPER_MODELS.find((s) => s.id === 'base') ?? LOCAL_WHISPER_MODELS[1];
    }
    if (norm.includes('tiny')) {
      return LOCAL_WHISPER_MODELS.find((s) => s.id === 'tiny') ?? LOCAL_WHISPER_MODELS[0];
    }
  }
  return LOCAL_WHISPER_MODELS.find((s) => s.id === 'small') ?? LOCAL_WHISPER_MODELS[0];
}

export interface BrowserHardwareCaps {
  webgpuAvailable: boolean;
  shaderF16Available: boolean;
  deviceLabel: string;
}

export async function detectBrowserHardware(): Promise<BrowserHardwareCaps> {
  try {
    const navGpu = (navigator as Navigator & {
      gpu?: {
        requestAdapter?: (opts?: { powerPreference?: string }) => Promise<{
          features?: { has?: (name: string) => boolean };
          info?: { description?: string; vendor?: string; architecture?: string };
        } | null>;
      };
    }).gpu;

    if (navGpu?.requestAdapter) {
      const adapter = await navGpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        const hasF16 = Boolean(adapter.features?.has?.('shader-f16'));
        const info = adapter.info;
        const desc = [info?.description, info?.vendor, info?.architecture]
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean)[0];
        const deviceLabel = desc
          ? `WebGPU 显卡加速（${desc}）`
          : 'WebGPU 显卡硬件加速';
        return {
          webgpuAvailable: true,
          shaderF16Available: hasF16,
          deviceLabel
        };
      }
    }
  } catch {
    // 降级为 CPU WASM
  }

  return {
    webgpuAvailable: false,
    shaderF16Available: false,
    deviceLabel: 'CPU 模式（WebAssembly SIMD）'
  };
}

export function pickRuntimeDeviceAndDtype(
  spec: WhisperModelSpec,
  hw: BrowserHardwareCaps
): { device: 'webgpu' | 'wasm'; dtype: 'fp16' | 'q4' | 'q8' } {
  if (hw.webgpuAvailable) {
    const dtype =
      spec.webgpuDtype === 'fp16' && !hw.shaderF16Available ? 'q4' : spec.webgpuDtype;
    return { device: 'webgpu', dtype };
  }
  return { device: 'wasm', dtype: spec.wasmDtype };
}

export function configureTransformersRuntime(remoteHost: string): void {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = true;
  // 关闭 WASM Blob 缓存，直接加载打包在扩展 dist/ort/ 内的本地运行时，100% 满足 MV3 CSP
  env.useWasmCache = false;
  env.cacheKey = TRANSFORMERS_CACHE_NAME;
  env.remoteHost = remoteHost.replace(/\/+$/, '');

  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL && env.backends?.onnx?.wasm) {
    const ortBase = chrome.runtime.getURL('ort/');
    const resolvedWasmUrl =
      typeof location !== 'undefined'
        ? new URL(ortWasmUrl, location.href).href
        : chrome.runtime.getURL(ortWasmUrl.replace(/^\.?\//, ''));
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${ortBase}ort-wasm-simd-threaded.asyncify.mjs`,
      wasm: resolvedWasmUrl
    };
    env.backends.onnx.wasm.proxy = false;
    env.backends.onnx.wasm.numThreads = 1;
  }
}

export interface ParsedCacheEntry {
  url: string;
  contentLength: number;
}

/**
 * 纯函数：根据浏览器 Cache API 中的 URL 列表汇总各档 Whisper 模型的安装状态。
 */
export function summarizeCachedWhisperModels(entries: ParsedCacheEntry[]): LocalWhisperModelState[] {
  return LOCAL_WHISPER_MODELS.map((spec) => {
    const needle = `/${spec.repoId.toLowerCase()}/resolve/`;
    const matched = entries.filter((item) => item.url.toLowerCase().includes(needle));

    let hasEncoder = false;
    let hasDecoder = false;
    let totalBytes = 0;
    let cachedHost: string | undefined;
    let dtypeHint: string | undefined;

    for (const item of matched) {
      totalBytes += Math.max(0, item.contentLength);
      const lower = item.url.toLowerCase();
      if (!cachedHost) {
        try {
          cachedHost = new URL(item.url).origin;
        } catch {
          // 忽略异常 URL
        }
      }
      if (/\/onnx\/encoder_model[^/]*\.onnx$/.test(lower)) {
        hasEncoder = true;
        if (lower.includes('_q4')) dtypeHint = 'q4';
        else if (lower.includes('_fp16')) dtypeHint = 'fp16';
        else if (lower.includes('_quantized') || lower.includes('_int8') || lower.includes('_uint8')) {
          dtypeHint = 'q8';
        }
      }
      if (/\/onnx\/decoder_model_merged[^/]*\.onnx$/.test(lower)) {
        hasDecoder = true;
      }
    }

    return {
      specId: spec.id,
      installed: hasEncoder && hasDecoder,
      cachedBytes: totalBytes > 0 ? totalBytes : undefined,
      cachedDtypeHint: dtypeHint,
      cachedHost
    };
  });
}

/**
 * 毫秒级检测浏览器本地 Cache API 中已下载的 Whisper 模型及 WebGPU 硬件能力，无需任何外部脚本或服务。
 */
export async function inspectBrowserWhisperModels(): Promise<LocalWhisperInspectResult> {
  const startedAt = Date.now();
  try {
    const hw = await detectBrowserHardware();
    const entries: ParsedCacheEntry[] = [];

    if (typeof caches !== 'undefined') {
      const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
      const requests = await cache.keys();
      await Promise.all(
        requests.map(async (req) => {
          try {
            const resp = await cache.match(req);
            const lenHeader = resp?.headers.get('content-length');
            const parsedLen = lenHeader ? Number(lenHeader) : 0;
            entries.push({
              url: req.url,
              contentLength: Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : 0
            });
          } catch {
            entries.push({ url: req.url, contentLength: 0 });
          }
        })
      );
    }

    let storageUsedBytes: number | undefined;
    let storageQuotaBytes: number | undefined;
    try {
      const est = await navigator.storage?.estimate?.();
      if (est) {
        storageUsedBytes = est.usage;
        storageQuotaBytes = est.quota;
      }
    } catch {
      // 部分环境不支持 storage.estimate
    }

    return {
      ok: true,
      webgpuAvailable: hw.webgpuAvailable,
      shaderF16Available: hw.shaderF16Available,
      deviceLabel: hw.deviceLabel,
      storageUsedBytes,
      storageQuotaBytes,
      models: summarizeCachedWhisperModels(entries),
      latencyMs: Date.now() - startedAt
    };
  } catch (err) {
    return {
      ok: false,
      webgpuAvailable: false,
      shaderF16Available: false,
      deviceLabel: '未知',
      models: LOCAL_WHISPER_MODELS.map((s) => ({ specId: s.id, installed: false })),
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * 一键清理指定 Whisper 模型在浏览器中的本地缓存以释放磁盘空间。
 */
export async function deleteBrowserWhisperModelCache(
  specId: WhisperModelSpec['id']
): Promise<number> {
  const spec = LOCAL_WHISPER_MODELS.find((s) => s.id === specId);
  if (!spec || typeof caches === 'undefined') return 0;

  const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
  const requests = await cache.keys();
  const needle = `/${spec.repoId.toLowerCase()}/resolve/`;
  let removed = 0;

  for (const req of requests) {
    if (req.url.toLowerCase().includes(needle)) {
      const ok = await cache.delete(req);
      if (ok) removed += 1;
    }
  }
  return removed;
}

type ProgressInfoLike = {
  status?: string;
  file?: string;
  progress?: number;
  loaded?: number;
  total?: number;
};

/**
 * 在浏览器内直接下载补齐指定 Whisper 模型至本地持久化缓存，并实时回调下载进度。
 */
export async function downloadBrowserWhisperModel(
  specId: WhisperModelSpec['id'],
  mirrorMode: WhisperMirrorMode,
  onProgress?: (evt: LocalWhisperDownloadProgress) => void
): Promise<{ device: 'webgpu' | 'wasm'; dtype: string }> {
  const spec = LOCAL_WHISPER_MODELS.find((s) => s.id === specId);
  if (!spec) {
    throw new Error(`未知的 Whisper 模型规格：${specId}`);
  }

  const hw = await detectBrowserHardware();
  const remoteHost = getWhisperRemoteHost(mirrorMode);
  configureTransformersRuntime(remoteHost);

  const fileTotals = new Map<string, { loaded: number; total: number }>();
  const progressCallback = (info: ProgressInfoLike) => {
    if (!onProgress) return;
    if (info.status === 'progress_total' && typeof info.progress === 'number') {
      onProgress({
        specId,
        progress: Math.max(0, Math.min(100, info.progress)),
        loadedBytes: Number(info.loaded) || 0,
        totalBytes: Number(info.total) || 0,
        status: 'downloading'
      });
      return;
    }
    if (info.status === 'progress' && info.file) {
      fileTotals.set(info.file, {
        loaded: Number(info.loaded) || 0,
        total: Number(info.total) || 0
      });
      let loaded = 0;
      let total = 0;
      for (const v of fileTotals.values()) {
        loaded += v.loaded;
        total += v.total;
      }
      const pct = total > 0 ? (loaded / total) * 100 : Number(info.progress) || 0;
      onProgress({
        specId,
        progress: Math.max(0, Math.min(100, pct)),
        loadedBytes: loaded,
        totalBytes: total,
        currentFile: info.file,
        status: 'downloading'
      });
    }
  };

  const primary = pickEffectiveRuntimeChoice(spec, hw);
  let chosenDevice = primary.device;
  let chosenDtype: 'fp16' | 'q4' | 'q8' = primary.dtype;
  let pipe: AutomaticSpeechRecognitionPipeline | null = null;

  try {
    pipe = (await pipeline('automatic-speech-recognition', spec.repoId, {
      device: chosenDevice,
      dtype: chosenDtype,
      progress_callback: progressCallback
    } as Record<string, unknown>)) as unknown as AutomaticSpeechRecognitionPipeline;
  } catch (err) {
    // 若 WebGPU 初始化失败，平滑回退到 WASM 再次拉取校验
    if (chosenDevice === 'webgpu') {
      chosenDevice = 'wasm';
      chosenDtype = spec.wasmDtype;
      fileTotals.clear();
      pipe = (await pipeline('automatic-speech-recognition', spec.repoId, {
        device: chosenDevice,
        dtype: chosenDtype,
        progress_callback: progressCallback
      } as Record<string, unknown>)) as unknown as AutomaticSpeechRecognitionPipeline;
      // WebGPU 初始化失败后成功回退 WASM：记住该模型，后续直接走 WASM，避免每次转写都重试失败的 WebGPU 路径
      rememberWebgpuFallback(spec.repoId);
    } else {
      throw err;
    }
  } finally {
    if (pipe && typeof (pipe as unknown as { dispose?: () => Promise<void> }).dispose === 'function') {
      try {
        await (pipe as unknown as { dispose: () => Promise<void> }).dispose();
      } catch {
        // 忽略释放异常
      }
    }
  }

  onProgress?.({
    specId,
    progress: 100,
    loadedBytes: 0,
    totalBytes: 0,
    status: 'ready',
    message: `${spec.name} 已缓存就绪`
  });

  return { device: chosenDevice, dtype: chosenDtype };
}

/**
 * 将压缩音频字节（m4a/mp4/wav）解码并重采样为 Whisper 所需的 16kHz 单声道 Float32Array。
 */
export async function decodeAudioBytesToPcm16k(audioBytes: Uint8Array): Promise<Float32Array> {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('当前浏览器上下文不支持 Web Audio 音频解码。');
  }

  const ctx = new AudioCtx();
  try {
    const rawBuffer = audioBytes.buffer.slice(
      audioBytes.byteOffset,
      audioBytes.byteOffset + audioBytes.byteLength
    ) as ArrayBuffer;
    const decoded = await ctx.decodeAudioData(rawBuffer);
    const targetRate = 16000;
    const targetLength = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineAudioContext(1, targetLength, targetRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ==================== Offscreen 单例管道管理与转写 ====================

let cachedPipeKey = '';
let cachedPipe: AutomaticSpeechRecognitionPipeline | null = null;
let whisperLockQueue: Promise<unknown> = Promise.resolve();

/**
 * 仅在本次 offscreen 会话内记忆「该模型 WebGPU 初始化失败、已成功回退 WASM」，
 * 让后续转写直接复用 WASM 管道，而不是每次重新选 webgpu 导致 cache key 不匹配 → 销毁可用管道并重试失败路径。
 */
const webgpuFallbackRepos = new Set<string>();

export function rememberWebgpuFallback(repoId: string): void {
  if (repoId) webgpuFallbackRepos.add(repoId);
}

/** 清空 WebGPU 回退记忆（测试 / 故障排查用）。 */
export function clearWebgpuFallbackMemory(): void {
  webgpuFallbackRepos.clear();
}

/**
 * 纯函数：结合 WebGPU 回退记忆选择实际运行设备与精度。
 * 已确认 WebGPU 失败的模型直接走 WASM + spec.wasmDtype；其余按硬件能力选择。
 */
export function pickEffectiveRuntimeChoice(
  spec: WhisperModelSpec,
  hw: BrowserHardwareCaps,
  webgpuFailedRepoIds: ReadonlySet<string> = webgpuFallbackRepos
): { device: 'webgpu' | 'wasm'; dtype: 'fp16' | 'q4' | 'q8' } {
  if (hw.webgpuAvailable && !webgpuFailedRepoIds.has(spec.repoId)) {
    return pickRuntimeDeviceAndDtype(spec, hw);
  }
  return { device: 'wasm', dtype: spec.wasmDtype };
}

function whisperAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function throwIfWhisperAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw whisperAbortError();
}

function runWithWhisperLock<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  // 已取消的任务不再入队，避免占住队列拖慢后续转写
  if (signal?.aborted) return Promise.reject(whisperAbortError());
  const runTask = () => {
    if (signal?.aborted) throw whisperAbortError();
    return task();
  };
  const next = whisperLockQueue.then(runTask, runTask);
  whisperLockQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * 释放当前 Offscreen 常驻的 Whisper 推理管道，归还显存/内存（删除模型缓存时调用）。
 */
export function disposeCachedWhisperPipeline(specId?: WhisperModelSpec['id']): Promise<boolean> {
  return runWithWhisperLock(async () => {
    if (!cachedPipe) return false;
    if (specId) {
      const spec = LOCAL_WHISPER_MODELS.find((m) => m.id === specId);
      if (spec && !cachedPipeKey.startsWith(`${spec.repoId}|`)) {
        return false;
      }
    }
    try {
      const disposable = cachedPipe as unknown as { dispose?: () => Promise<void> };
      await disposable.dispose?.();
    } catch {
      // 忽略释放异常
    }
    cachedPipe = null;
    cachedPipeKey = '';
    return true;
  });
}

async function getOrCreateInferencePipeline(
  spec: WhisperModelSpec,
  mirrorMode: WhisperMirrorMode,
  onStatus?: (msg: string) => void,
  signal?: AbortSignal
): Promise<{
  pipe: AutomaticSpeechRecognitionPipeline;
  device: 'webgpu' | 'wasm';
  dtype: string;
}> {
  throwIfWhisperAborted(signal);
  const inspect = await inspectBrowserWhisperModels();
  throwIfWhisperAborted(signal);
  const cachedState = inspect.models.find((m) => m.specId === spec.id);
  const hw: BrowserHardwareCaps = {
    webgpuAvailable: inspect.webgpuAvailable,
    shaderF16Available: inspect.shaderF16Available,
    deviceLabel: inspect.deviceLabel
  };

  // 如果该模型已在某镜像域名下缓存过，优先沿用缓存域名确保 100% 离线命中不重下
  const effectiveHost = cachedState?.installed && cachedState.cachedHost
    ? cachedState.cachedHost
    : getWhisperRemoteHost(mirrorMode);
  configureTransformersRuntime(effectiveHost);

  // 带回退记忆的选择：WebGPU 曾失败的模型直接走 WASM，缓存 key 稳定命中同一管道
  const primary = pickEffectiveRuntimeChoice(spec, hw);
  let device: 'webgpu' | 'wasm' = primary.device;
  let dtype: 'fp16' | 'q4' | 'q8' = primary.dtype;

  // 若本地已缓存 q8 而未缓存 q4/fp16，优先匹配已缓存的精度避免重复下载
  if (cachedState?.installed && cachedState.cachedDtypeHint) {
    if (cachedState.cachedDtypeHint === 'q8' && device === 'wasm') {
      dtype = 'q8';
    } else if (cachedState.cachedDtypeHint === 'q4') {
      dtype = 'q4';
    } else if (cachedState.cachedDtypeHint === 'fp16' && device === 'webgpu' && hw.shaderF16Available) {
      dtype = 'fp16';
    }
  }

  const key = `${spec.repoId}|${device}|${dtype}|${effectiveHost}`;
  if (cachedPipe && cachedPipeKey === key) {
    return { pipe: cachedPipe, device, dtype };
  }
  throwIfWhisperAborted(signal);

  // 释放旧模型显存
  if (cachedPipe) {
    try {
      const disposable = cachedPipe as unknown as { dispose?: () => Promise<void> };
      await disposable.dispose?.();
    } catch {
      // 忽略
    }
    cachedPipe = null;
    cachedPipeKey = '';
  }

  let lastReportAt = 0;
  const progressCallback = (info: ProgressInfoLike) => {
    if (!onStatus) return;
    const now = Date.now();
    if (info.status === 'progress_total' && typeof info.progress === 'number') {
      if (now - lastReportAt < 350 && info.progress < 99) return;
      lastReportAt = now;
      onStatus(`正在加载/缓存本地 ${spec.name}（${Math.round(info.progress)}%）…`);
    } else if (info.status === 'initiate' && info.file?.endsWith('.onnx')) {
      onStatus(`正在准备本地 ${spec.name} 权重文件…`);
    }
  };

  onStatus?.(
    cachedState?.installed
      ? `正在从本地缓存加载 ${spec.name}（${device === 'webgpu' ? 'WebGPU 显卡加速' : 'CPU WASM'}）…`
      : `首次使用 ${spec.name}，正在自动下载并缓存到本地浏览器…`
  );

  try {
    cachedPipe = (await pipeline('automatic-speech-recognition', spec.repoId, {
      device,
      dtype,
      progress_callback: progressCallback
    } as Record<string, unknown>)) as unknown as AutomaticSpeechRecognitionPipeline;
    cachedPipeKey = key;
    throwIfWhisperAborted(signal);
    return { pipe: cachedPipe, device, dtype };
  } catch (err) {
    if (signal?.aborted) throw whisperAbortError();
    if (device === 'webgpu') {
      onStatus?.(`WebGPU 加载受限，正在自动切换 CPU 模式加载 ${spec.name}…`);
      device = 'wasm';
      dtype = spec.wasmDtype;
      throwIfWhisperAborted(signal);
      cachedPipe = (await pipeline('automatic-speech-recognition', spec.repoId, {
        device,
        dtype,
        progress_callback: progressCallback
      } as Record<string, unknown>)) as unknown as AutomaticSpeechRecognitionPipeline;
      cachedPipeKey = `${spec.repoId}|${device}|${dtype}|${effectiveHost}`;
      rememberWebgpuFallback(spec.repoId);
      throwIfWhisperAborted(signal);
      return { pipe: cachedPipe, device, dtype };
    }
    throw err;
  }
}

export interface RawWhisperOutput {
  text?: string;
  chunks?: Array<{ text?: string; timestamp?: [number | null, number | null] }>;
}

/**
 * 把 transformers.js Whisper 原始输出规整为字幕分段。
 * 结束时间戳缺失/非数值/早于起点时以起点兜底，绝不伪造 `start + 2` 这类假时长（与 asr.ts 的 chunks 解析口径一致）。
 */
export function normalizeWhisperSegments(rawOutput: RawWhisperOutput | null | undefined): SubtitleSegment[] {
  const segments: SubtitleSegment[] = [];
  if (!Array.isArray(rawOutput?.chunks)) return segments;
  for (const chunk of rawOutput.chunks) {
    const content = (chunk.text || '').replace(/\s+/g, ' ').trim();
    if (!content) continue;
    const rawStart = chunk.timestamp?.[0];
    const rawEnd = chunk.timestamp?.[1];
    const start = typeof rawStart === 'number' && Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
    const end = typeof rawEnd === 'number' && Number.isFinite(rawEnd) ? Math.max(start, rawEnd) : start;
    segments.push({ from: start, to: end, content });
  }
  return segments;
}

export async function transcribeAudioWithBrowserWhisper(params: {
  audioBytes: Uint8Array;
  model: string;
  language?: string;
  mirrorMode?: WhisperMirrorMode;
  onStatus?: (msg: string) => void;
  /** 可选取消信号：队列等待、解码/加载后的检查点以及生成步进（stopping_criteria）都会响应取消 */
  signal?: AbortSignal;
}): Promise<{ segments: SubtitleSegment[]; hasTimestamps: boolean; device: string }> {
  return runWithWhisperLock(async () => {
    const signal = params.signal;
    throwIfWhisperAborted(signal);
    const spec = resolveWhisperSpec(params.model);
    const mirrorMode = params.mirrorMode ?? 'mirror';

    params.onStatus?.('正在浏览器内解码音频为 16kHz 语音流…');
    const pcm16k = await decodeAudioBytesToPcm16k(params.audioBytes);
    throwIfWhisperAborted(signal);

    const { pipe, device } = await getOrCreateInferencePipeline(spec, mirrorMode, params.onStatus, signal);
    throwIfWhisperAborted(signal);

    params.onStatus?.(
      `正在使用浏览器内置 ${spec.name}（${device === 'webgpu' ? 'WebGPU 显卡加速' : 'CPU WASM'}）离线转写…`
    );

    const callOptions: Record<string, unknown> = {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
      task: 'transcribe'
    };
    const lang = (params.language || '').trim().toLowerCase();
    if (lang && lang !== 'auto') {
      callOptions.language = lang;
    }

    // 生成步进可被取消：transformers.js 在每个解码步调用 stopping_criteria，interrupt 后下一个 token 即停止
    const stopper = signal ? new InterruptableStoppingCriteria() : undefined;
    const onAbort = () => stopper?.interrupt();
    if (stopper && signal) {
      if (signal.aborted) stopper.interrupt();
      else signal.addEventListener('abort', onAbort, { once: true });
      callOptions.stopping_criteria = stopper;
    }

    let rawOutput: RawWhisperOutput | null | undefined;
    try {
      rawOutput = await (pipe as unknown as (
      audio: Float32Array,
      opts: Record<string, unknown>
      ) => Promise<RawWhisperOutput>)(pcm16k, callOptions);
    } catch (err) {
      if (signal?.aborted) throw whisperAbortError();
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    throwIfWhisperAborted(signal);

    const segments = normalizeWhisperSegments(rawOutput);
    if (segments.length > 0) {
      return {
        segments,
        hasTimestamps: true,
        device: device === 'webgpu' ? 'WebGPU 加速' : 'CPU WASM'
      };
    }

    const plainText = (rawOutput?.text || '').replace(/\s+/g, ' ').trim();
    if (!plainText) {
      throw new Error('本地 Whisper 转写完成，但未识别出有效人声内容（可能为纯音乐或静音片段）。');
    }

    return {
      segments: [{ from: 0, to: 0, content: plainText }],
      hasTimestamps: false,
      device: device === 'webgpu' ? 'WebGPU 加速' : 'CPU WASM'
    };
  }, params.signal);
}
