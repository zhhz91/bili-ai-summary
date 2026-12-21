import { isLocalEndpoint } from '../shared/storage';
import { insecureEndpointReason } from '../shared/net-permissions';
import { base64ToUint8Array, encodeMonoWav16Bit } from '../shared/vad';
import type {
  AsrConfig,
  SubtitleSegment,
  TestConnectionResult,
  VadAudioSlice
} from '../shared/types';

/**
 * 清理 SenseVoice 等模型偶尔夹带的控制标签（如 <|zh|>、<|NEUTRAL|>、<|BGM|>）。
 */
export function cleanAsrText(raw: string): string {
  return raw
    .replace(/<\|[^|>]+\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 判断模型是否属于服务端不原生输出逐句时间戳的 ASR（适合启用本地 VAD 切片补齐时间戳）。
 */
export function isTimestampLessAsrModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.includes('sensevoice') || m.includes('telespeech');
}

/**
 * 将用户填写的 ASR Base URL 规范化为 OpenAI 兼容 /audio/transcriptions 端点。
 */
export function resolveTranscriptionsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error('请先在完整设置中填写语音转写（ASR）的 Base URL。');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`ASR Base URL 格式无效：${rawBaseUrl}`);
  }

  // 只在 pathname 上做规范化与补全，query（如 Azure 的 ?api-version=...）原样保留
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (/\/audio\/transcriptions$/i.test(pathname)) {
    parsed.pathname = pathname;
    return parsed.toString();
  }

  if (pathname === '' || pathname === '/') {
    parsed.pathname = '/v1/audio/transcriptions';
    return parsed.toString();
  }

  parsed.pathname = `${pathname}/audio/transcriptions`;
  return parsed.toString();
}

export interface RawTranscriptionResponse {
  text?: string;
  segments?: Array<{
    start?: number;
    end?: number;
    text?: string;
  }>;
  chunks?: Array<{
    timestamp?: [number | null, number | null];
    text?: string;
  }>;
  words?: Array<{
    start?: number;
    end?: number;
    word?: string;
  }>;
  error?: { message?: string };
}

export interface AsrTranscriptionResult {
  segments: SubtitleSegment[];
  /** 接口是否返回了真实音频时间轴；若为 false 表示纯文本转写，绝不伪造假时间戳 */
  hasTimestamps: boolean;
}

/**
 * 提取 ASR 响应中的错误字段：兼容 `{error:{message}}`、字符串 error 以及 `{error:{code}}`。
 */
function extractAsrApiError(json: unknown): string | undefined {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined;
  const err = (json as Record<string, unknown>).error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
    if (typeof record.code === 'string' && record.code.trim()) return `错误码 ${record.code.trim()}`;
    if (typeof record.code === 'number') return `错误码 ${record.code}`;
    return '服务端返回了未说明原因的错误';
  }
  return undefined;
}

/**
 * 解析各类兼容转写接口的响应：
 * 1. 优先提取标准 OpenAI / 本地 Whisper verbose_json 的 segments；
 * 2. 兼容 HuggingFace / 部分网关返回的 chunks（timestamp: [start, end]）；
 * 3. 兼容仅返回 word-level words 数组时自动聚合为句；
 * 4. 若接口确实只返回纯 text（如 SenseVoiceSmall），保留纯文本分段但明确标记 hasTimestamps: false，
 *    不再按字数比例伪造假时间戳误导用户。
 */
export function parseTranscriptionPayload(json: RawTranscriptionResponse): AsrTranscriptionResult {
  const apiError = extractAsrApiError(json);
  if (apiError) {
    throw new Error(`语音转写返回错误：${apiError}`);
  }

  // 1. 标准 segments（OpenAI Whisper / 本地 Whisper 服务等）
  if (Array.isArray(json.segments) && json.segments.length > 0) {
    const parsed = json.segments
      .map((seg) => ({
        from: Math.max(0, Number(seg.start) || 0),
        to: Math.max(Number(seg.start) || 0, Number(seg.end) || Number(seg.start) || 0),
        content: (seg.text || '').replace(/\s+/g, ' ').trim()
      }))
      .filter((seg) => seg.content.length > 0);
    if (parsed.length > 0) {
      return { segments: parsed, hasTimestamps: true };
    }
  }

  // 2. chunks（timestamp: [start, end]）
  if (Array.isArray(json.chunks) && json.chunks.length > 0) {
    const parsed = json.chunks
      .map((chunk) => {
        const start = Math.max(0, Number(chunk.timestamp?.[0]) || 0);
        const end = Math.max(start, Number(chunk.timestamp?.[1]) || start);
        return {
          from: start,
          to: end,
          content: (chunk.text || '').replace(/\s+/g, ' ').trim()
        };
      })
      .filter((seg) => seg.content.length > 0);
    if (parsed.length > 0) {
      return { segments: parsed, hasTimestamps: true };
    }
  }

  // 3. words 词级时间戳聚合
  if (Array.isArray(json.words) && json.words.length > 0) {
    const segments: SubtitleSegment[] = [];
    let curStart = Math.max(0, Number(json.words[0].start) || 0);
    let curEnd = curStart;
    let buf: string[] = [];

    const flush = () => {
      const content = buf.join('').replace(/\s+/g, ' ').trim();
      if (content) {
        segments.push({ from: curStart, to: curEnd, content });
      }
      buf = [];
    };

    for (const w of json.words) {
      const token = w.word ?? '';
      if (!token) continue;
      const ws = Math.max(0, Number(w.start) || curEnd);
      const we = Math.max(ws, Number(w.end) || ws);
      if (buf.length === 0) curStart = ws;
      buf.push(token);
      curEnd = we;
      if (/[。！？!?.]$/.test(token.trim()) || curEnd - curStart >= 8) {
        flush();
      }
    }
    flush();

    if (segments.length > 0) {
      return { segments, hasTimestamps: true };
    }
  }

  // 4. 仅返回纯文本（无时间轴）——拆句便于阅读，但严禁伪造时间戳
  const plainText = cleanAsrText(json.text || '');
  if (!plainText) {
    throw new Error('语音转写完成，但未识别出有效人声文本（可能为纯音乐或静音视频）。');
  }

  const sentences = plainText
    .replace(/\r\n?/g, '\n')
    .split(/(?<=[。！？!?.\n])\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    segments: sentences.map((content) => ({ from: 0, to: 0, content })),
    hasTimestamps: false
  };
}

async function sendTranscriptionRequest(
  endpoint: string,
  asr: AsrConfig,
  audioBlob: Blob,
  filename: string,
  mode: 'verbose_with_granularity' | 'verbose_only' | 'plain',
  signal?: AbortSignal
): Promise<Response> {
  const insecure = insecureEndpointReason(endpoint);
  if (insecure) throw new Error(insecure);
  const headers: Record<string, string> = {};
  const key = asr.apiKey.trim();
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  } else if (!isLocalEndpoint(asr.baseUrl)) {
    throw new Error('请先在设置中填写语音转写（ASR）的 API Key。');
  }

  const form = new FormData();
  form.append('file', audioBlob, filename);
  form.append('model', asr.model.trim());
  if (asr.language.trim()) {
    form.append('language', asr.language.trim());
  }
  if (mode === 'verbose_with_granularity') {
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
  } else if (mode === 'verbose_only') {
    form.append('response_format', 'verbose_json');
  }

  return fetch(endpoint, {
    method: 'POST',
    headers,
    body: form,
    signal,
    // 上传音频且携带 API Key 的请求禁止自动跟随重定向，避免内容/密钥被转发到第三方主机
    redirect: 'error'
  });
}

const ASR_MAX_ATTEMPTS = 3;
const ASR_RETRY_BASE_DELAY_MS = 800;

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function isRetriableAsrStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** 内部信号：同批其他切片已发生致命失败，正在重试的 worker 应尽快退出（不覆盖原始致命错误）。 */
class AsrRetryCancelledError extends Error {
  constructor() {
    super('语音转写重试已取消');
    this.name = 'AsrRetryCancelledError';
  }
}

/** 内部信号：整段转写时接口不支持当前 response_format（HTTP 400/422），由调用方降级到下一档格式。 */
class AsrFormatUnsupportedError extends Error {
  readonly status: number;
  readonly bodyText: string;
  constructor(status: number, bodyText: string) {
    super(`语音转写接口不支持当前响应格式（HTTP ${status}）`);
    this.name = 'AsrFormatUnsupportedError';
    this.status = status;
    this.bodyText = bodyText;
  }
}

function sleepAsrRetry(
  ms: number,
  signal?: AbortSignal,
  isCancelled?: () => boolean
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (isCancelled?.()) {
      reject(new AsrRetryCancelledError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      if (isCancelled?.()) reject(new AsrRetryCancelledError());
      else resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface AsrRequestRetryOptions {
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  request: () => Promise<Response>;
  describeNetworkError: (reason: string, attempts: number) => string;
  describeHttpError: (status: number, bodyText: string, retrySuffix: string) => string;
  /** 整段转写：把 400/422 视为“格式不支持”交给调用方降级，而不是直接抛最终错误。 */
  treatFormatRejection?: boolean;
}

/**
 * 统一的 ASR 请求重试：网络异常与 HTTP 408/429/5xx 退避重试共 3 次；
 * 整段转写与本地 VAD 切片两条路径共用同一套重试与错误语义。
 */
async function fetchAsrWithRetry(options: AsrRequestRetryOptions): Promise<Response> {
  const { signal, isCancelled } = options;
  for (let attempt = 0; attempt < ASR_MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw abortError();
    if (isCancelled?.()) throw new AsrRetryCancelledError();

    let resp: Response;
    try {
      resp = await options.request();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (isCancelled?.()) throw new AsrRetryCancelledError();
      if (attempt < ASR_MAX_ATTEMPTS - 1) {
        await sleepAsrRetry(ASR_RETRY_BASE_DELAY_MS * (attempt + 1), signal, isCancelled);
        continue;
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(options.describeNetworkError(reason, ASR_MAX_ATTEMPTS));
    }

    if (!resp.ok) {
      let errText = '';
      try {
        errText = await resp.text();
      } catch (err) {
        if (signal?.aborted) throw err;
      }
      if (options.treatFormatRejection && (resp.status === 400 || resp.status === 422)) {
        throw new AsrFormatUnsupportedError(resp.status, errText);
      }
      if (isRetriableAsrStatus(resp.status)) {
        if (attempt < ASR_MAX_ATTEMPTS - 1) {
          await sleepAsrRetry(ASR_RETRY_BASE_DELAY_MS * (attempt + 1), signal, isCancelled);
          continue;
        }
        throw new Error(
          options.describeHttpError(resp.status, errText, `，已重试 ${ASR_MAX_ATTEMPTS} 次`)
        );
      }
      throw new Error(options.describeHttpError(resp.status, errText, ''));
    }
    return resp;
  }
  // 循环体只会在重试耗尽时抛错，这里仅用于满足穷尽性。
  throw new Error(options.describeNetworkError('未知错误', ASR_MAX_ATTEMPTS));
}

const TRANSCRIBE_MODES = ['verbose_with_granularity', 'verbose_only', 'plain'] as const;

export async function transcribeAudioBlob(
  asr: AsrConfig,
  audioBlob: Blob,
  signal?: AbortSignal
): Promise<AsrTranscriptionResult> {
  const endpoint = resolveTranscriptionsUrl(asr.baseUrl);
  if (!asr.model.trim()) {
    throw new Error('请先在设置中填写语音转写模型名称（Model）。');
  }

  // 依次尝试：带 segment 粒度 -> 仅 verbose_json -> 标准默认格式（兼容 SenseVoice 等精简网关）；
  // 每一档内部对网络异常/408/429/5xx 做 3 次退避重试，仅 400/422 才降级到下一档格式。
  for (let modeIndex = 0; modeIndex < TRANSCRIBE_MODES.length; modeIndex++) {
    const mode = TRANSCRIBE_MODES[modeIndex];
    let resp: Response;
    try {
      resp = await fetchAsrWithRetry({
        signal,
        treatFormatRejection: true,
        request: () => sendTranscriptionRequest(endpoint, asr, audioBlob, 'bilibili_audio.m4a', mode, signal),
        describeNetworkError: (reason, attempts) =>
          `语音转写接口网络请求失败（已重试 ${attempts} 次）：${reason}`,
        describeHttpError: (status, bodyText, retrySuffix) =>
          `语音转写接口失败（HTTP ${status}${retrySuffix}）：${bodyText.slice(0, 220)}`
      });
    } catch (err) {
      if (err instanceof AsrFormatUnsupportedError) {
        if (modeIndex < TRANSCRIBE_MODES.length - 1) continue;
        throw new Error(`语音转写接口失败（HTTP ${err.status}）：${err.bodyText.slice(0, 220)}`);
      }
      throw err;
    }

    let json: RawTranscriptionResponse;
    try {
      json = (await resp.json()) as RawTranscriptionResponse;
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(
        `语音转写接口响应解析失败（不是合法 JSON）：${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error('语音转写接口返回了无法识别的响应（不是 JSON 对象）。');
    }
    return parseTranscriptionPayload(json);
  }
  throw new Error('语音转写失败：未收到有效响应。');
}

/**
 * 将本地 VAD 切分好的多段 WAV 语音并发提交给 SenseVoiceSmall 等免费 ASR 识别，
 * 自动过滤纯 BGM/空识别片段并回填每段真实的音频起止秒数！
 */
export async function transcribeVadSlices(
  asr: AsrConfig,
  slices: VadAudioSlice[],
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void
): Promise<AsrTranscriptionResult> {
  const endpoint = resolveTranscriptionsUrl(asr.baseUrl);
  if (!asr.model.trim()) {
    throw new Error('请先在设置中填写语音转写模型名称（Model）。');
  }

  const total = slices.length;
  const results: Array<SubtitleSegment | null> = new Array(total).fill(null);
  let nextIndex = 0;
  let completed = 0;
  let fatalError: Error | null = null;

  const transcribeOneSlice = async (slice: VadAudioSlice, idx: number): Promise<SubtitleSegment | null> => {
    const wavBytes = base64ToUint8Array(slice.wavBase64);
    const sliceBuffer = wavBytes.buffer.slice(
      wavBytes.byteOffset,
      wavBytes.byteOffset + wavBytes.byteLength
    ) as ArrayBuffer;
    const blob = new Blob([sliceBuffer], { type: 'audio/wav' });
    const sliceLabel = `第 ${idx + 1}/${total} 段`;

    const resp = await fetchAsrWithRetry({
      signal,
      // 同批其它切片已发生致命错误后，在飞 worker 不再继续退避重试
      isCancelled: () => fatalError !== null,
      request: () => sendTranscriptionRequest(endpoint, asr, blob, `slice_${idx}.wav`, 'plain', signal),
      describeNetworkError: (reason, attempts) =>
        `语音转写${sliceLabel}网络请求失败（已重试 ${attempts} 次）：${reason}`,
      describeHttpError: (status, errText, retrySuffix) =>
        `语音转写${sliceLabel}失败（HTTP ${status}${retrySuffix}）：${errText.slice(0, 200)}`
    });

    let json: RawTranscriptionResponse;
    try {
      json = (await resp.json()) as RawTranscriptionResponse;
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(
        `语音转写${sliceLabel}响应解析失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error(`语音转写${sliceLabel}响应解析失败：返回内容不是 JSON 对象`);
    }
    const apiError = extractAsrApiError(json);
    if (apiError) {
      throw new Error(`语音转写${sliceLabel}返回错误：${apiError}`);
    }
    const text = cleanAsrText(json.text || '');
    // 只有成功响应里的空文本/纯符号才是纯 BGM；其余失败一律显式上报，绝不静默丢台词。
    if (!text || /^[\s.,!?;:。，！？；：\-~…♪♫]+$/.test(text)) {
      return null;
    }

    return {
      from: slice.startSec,
      to: slice.endSec,
      content: text
    };
  };

  // 控制 3 并发：兼顾识别速度与免费 API RPM 频控安全
  const workerCount = Math.min(3, total);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!fatalError) {
      const idx = nextIndex++;
      if (idx >= total) break;
      try {
        results[idx] = await transcribeOneSlice(slices[idx], idx);
      } catch (err) {
        if (signal?.aborted) throw err;
        // 同批其它切片已先失败：本 worker 是被取消的，不覆盖原始致命错误
        if (err instanceof AsrRetryCancelledError) return;
        if (!fatalError) {
          fatalError = err instanceof Error ? err : new Error(String(err));
        }
        return;
      }
      // 只有真正处理完的切片（含识别为纯 BGM 的 null）才计入完成进度，失败不虚报进度
      completed++;
      onProgress?.(completed, total);
    }
  });

  await Promise.all(workers);

  if (fatalError) {
    throw fatalError;
  }

  const segments = results
    .filter((item): item is SubtitleSegment => item !== null)
    .sort((a, b) => a.from - b.from);

  if (segments.length === 0) {
    throw new Error('语音转写完成，但未在音频中识别出有效人声台词（可能为纯音乐或静音视频）。');
  }

  return {
    segments,
    hasTimestamps: true
  };
}

/**
 * 探测语音转写（ASR）接口连通性：发送一段 0.6 秒 16kHz 极小测试 WAV，
 * 校验本地或云端服务是否可用，以及接口是否原生返回时间戳 segments。
 */
export async function testAsrConnection(
  asr: Pick<AsrConfig, 'baseUrl' | 'apiKey' | 'model' | 'language'>
): Promise<TestConnectionResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const endpoint = resolveTranscriptionsUrl(asr.baseUrl);
    if (!asr.model.trim()) {
      return { ok: false, latencyMs: 0, error: '请先填写 ASR 模型名称。' };
    }

    // 构造 0.6s 极小 16kHz 单声道测试 WAV（约 19KB）
    const samples = new Float32Array(16000 * 0.6);
    const wavBytes = encodeMonoWav16Bit(samples, 16000);
    const wavBuffer = wavBytes.buffer.slice(
      wavBytes.byteOffset,
      wavBytes.byteOffset + wavBytes.byteLength
    ) as ArrayBuffer;
    const blob = new Blob([wavBuffer], { type: 'audio/wav' });

    const fullCfg: AsrConfig = {
      enabled: true,
      presetId: 'custom',
      baseUrl: asr.baseUrl,
      apiKey: asr.apiKey,
      model: asr.model,
      language: asr.language,
      enableVadTimestamps: true
    };

    let resp = await sendTranscriptionRequest(
      endpoint,
      fullCfg,
      blob,
      'probe.wav',
      'verbose_with_granularity',
      controller.signal
    );

    if (!resp.ok && (resp.status === 400 || resp.status === 422)) {
      resp = await sendTranscriptionRequest(
        endpoint,
        fullCfg,
        blob,
        'probe.wav',
        'plain',
        controller.signal
      );
    }

    const latencyMs = Date.now() - startedAt;

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        latencyMs,
        error: `接口返回 HTTP ${resp.status}：${errText.slice(0, 180) || '请检查地址、模型名或服务是否支持 /audio/transcriptions'}`
      };
    }

    // HTTP 200 不代表可用：普通网站/网关错误页/登录页常返回 200 HTML，必须严格校验为合法 JSON 转写响应
    let rawText: string;
    try {
      rawText = await resp.text();
    } catch (err) {
      if (controller.signal.aborted) throw err;
      return { ok: false, latencyMs, error: '读取接口响应失败，请检查网络后重试。' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const contentType = resp.headers.get('content-type');
      const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 120);
      return {
        ok: false,
        latencyMs,
        error: `接口返回了非 JSON 响应（HTTP ${resp.status}${contentType ? `，Content-Type: ${contentType}` : ''}）：${snippet || '空响应'}。请确认 Base URL 指向语音转写接口，而不是普通网页或代理错误页。`
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        latencyMs,
        error: '接口返回了无法识别的 JSON 响应（不是对象），请确认 Base URL 指向语音转写接口。'
      };
    }
    const json = parsed as RawTranscriptionResponse;
    const apiError = extractAsrApiError(json);
    if (apiError) {
      return { ok: false, latencyMs, error: `服务端返回错误：${apiError}` };
    }
    const hasTranscriptionShape =
      typeof json.text === 'string' ||
      Array.isArray(json.segments) ||
      Array.isArray(json.chunks) ||
      Array.isArray(json.words);
    if (!hasTranscriptionShape) {
      return {
        ok: false,
        latencyMs,
        error: '接口返回了 200 但响应中缺少 text/segments/chunks/words 等转写字段，请确认 Base URL 指向语音转写接口。'
      };
    }

    const nativeTs =
      Array.isArray(json.segments) || Array.isArray(json.chunks) || Array.isArray(json.words);
    const tsHint = nativeTs
      ? '原生支持时间戳'
      : isTimestampLessAsrModel(asr.model)
        ? '纯文本模型，将自动启用本地 VAD 切片补齐精确时间戳'
        : '接口可用（建议开启本地 VAD 切片）';

    return {
      ok: true,
      latencyMs,
      replyPreview: tsHint
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    if (controller.signal.aborted) {
      return { ok: false, latencyMs, error: '连接超时（15 秒），请检查本地服务是否已启动或网络状态。' };
    }
    const localTip = isLocalEndpoint(asr.baseUrl)
      ? '（未检测到正在运行的本地语音模型服务，请确认已启动 faster-whisper-server / Speaches / whisper.cpp 并核对端口）'
      : '';
    return {
      ok: false,
      latencyMs,
      error: `${err instanceof Error ? err.message : String(err)} ${localTip}`.trim()
    };
  } finally {
    clearTimeout(timer);
  }
}
