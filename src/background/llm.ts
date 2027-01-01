import { isLocalEndpoint } from '../shared/storage';
import { insecureEndpointReason } from '../shared/net-permissions';
import { buildTemplateBuilderSystemPrompt, parseGeneratedCustomTemplateResponse } from '../shared/presets';
import { withMaterialBoundary } from '../shared/prompt-safety';
import type {
  ConnectionCheck,
  GenerateCustomTemplateResult,
  ModelProfile,
  TestConnectionResult,
  TokenUsage
} from '../shared/types';

/**
 * 将用户填写的 Base URL 智能规范化为 OpenAI Chat Completions 完整请求地址。
 * 示例：
 * - https://api.deepseek.com/v1 -> https://api.deepseek.com/v1/chat/completions
 * - https://api.deepseek.com -> https://api.deepseek.com/v1/chat/completions
 * - https://open.bigmodel.cn/api/paas/v4 -> https://open.bigmodel.cn/api/paas/v4/chat/completions
 * - https://example.com/v1/chat/completions -> 原样返回
 */
export function resolveChatCompletionsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error('请先配置 AI 模型的 Base URL。');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Base URL 格式无效：${rawBaseUrl}`);
  }

  // 只在 pathname 上做规范化与补全，query（如 Azure 的 ?api-version=...）原样保留
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(pathname)) {
    parsed.pathname = pathname;
    return parsed.toString();
  }

  // 仅填写了域名（无路径）时，默认补全 /v1/chat/completions
  if (pathname === '' || pathname === '/') {
    parsed.pathname = '/v1/chat/completions';
    return parsed.toString();
  }

  parsed.pathname = `${pathname}/chat/completions`;
  return parsed.toString();
}

function buildAuthHeaders(baseUrl: string, apiKey: string): Record<string, string> {
  const insecure = insecureEndpointReason(baseUrl);
  if (insecure) throw new Error(insecure);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  const key = apiKey.trim();
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  } else if (!isLocalEndpoint(baseUrl)) {
    throw new Error('请先在插件设置中填写 API Key。');
  }
  return headers;
}

function formatHttpError(status: number, bodyText: string, baseUrl: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string') {
      detail = parsed.error;
    } else if (parsed.error?.message) {
      detail = parsed.error.message;
    } else if (parsed.message) {
      detail = parsed.message;
    }
  } catch {
    detail = bodyText.slice(0, 240).trim();
  }

  const suffix = detail ? `：${detail}` : '';

  if (status === 401) return `鉴权失败（HTTP 401），请检查 API Key 是否正确${suffix}`;
  if (status === 403) return `访问被拒绝（HTTP 403），请检查 API Key 权限或账户状态${suffix}`;
  if (status === 404) return `接口或模型不存在（HTTP 404），请检查 Base URL（${baseUrl}）和模型名称${suffix}`;
  if (status === 429) return `请求受限或额度不足（HTTP 429）${suffix}`;
  if (
    (status === 400 || status === 415 || status === 422) &&
    /image_url|image\s+input|does not support.*image|vision|multimodal|multi-modal|content.*must be a string|unknown variant.*image/i.test(
      detail
    )
  ) {
    return `当前模型不支持图片输入（多模态）。请在设置页切换到支持识图的模型（如 DeepSeek 的 deepseek-flash、Gemini、GPT-4o 等）后再带图追问${suffix}`;
  }
  if (status >= 500) return `AI 服务端异常（HTTP ${status}），请稍后重试${suffix}`;
  return `AI 请求失败（HTTP ${status}）${suffix}`;
}

export interface ParsedSseEvent {
  delta?: string;
  thinking?: boolean;
  done?: boolean;
  usage?: TokenUsage;
  error?: string;
  finishReason?: string;
}

/**
 * 增量 SSE 事件解析器（遵循 data 多行拼接与空行分帧，同时容错部分中转
 * 直接用单换行分隔多个完整 JSON 帧的非标准写法）。
 */
export class SseStreamParser {
  private buffer = '';
  private dataLines: string[] = [];

  push(chunk: string): ParsedSseEvent[] {
    this.buffer += chunk;
    const events: ParsedSseEvent[] = [];
    for (;;) {
      const line = this.readLine(false);
      if (line === null) break;
      this.consumeLine(line, events);
    }
    return events;
  }

  finish(): ParsedSseEvent[] {
    const events: ParsedSseEvent[] = [];
    for (;;) {
      const line = this.readLine(true);
      if (line === null) break;
      this.consumeLine(line, events);
    }
    const pending = this.flushEvent();
    if (pending) events.push(pending);
    return events;
  }

  private readLine(flush: boolean): string | null {
    const b = this.buffer;
    for (let i = 0; i < b.length; i++) {
      if (b[i] === '\n') {
        this.buffer = b.slice(i + 1);
        return b.slice(0, i);
      }
      if (b[i] === '\r') {
        if (i === b.length - 1 && !flush) return null;
        const crlf = b[i + 1] === '\n';
        this.buffer = b.slice(i + (crlf ? 2 : 1));
        return b.slice(0, i);
      }
    }
    if (flush && b.length > 0) {
      this.buffer = '';
      return b;
    }
    return null;
  }

  private consumeLine(line: string, events: ParsedSseEvent[]): void {
    if (line === '') {
      const evt = this.flushEvent();
      if (evt) events.push(evt);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field !== 'data') return;

    if (this.dataLines.length > 0) {
      const joined = this.dataLines.join('\n').trim();
      let complete = joined === '[DONE]';
      if (!complete) {
        try {
          JSON.parse(joined);
          complete = true;
        } catch {
          complete = false;
        }
      }
      if (complete) {
        const prior = this.flushEvent();
        if (prior) events.push(prior);
      }
    }
    this.dataLines.push(value);
  }

  private flushEvent(): ParsedSseEvent | null {
    if (this.dataLines.length === 0) return null;
    const payload = this.dataLines.join('\n');
    this.dataLines = [];
    return parseSseDataLine(payload);
  }
}

/**
 * 判断模型是否为 OpenAI o1/o3/o4/gpt-5 等不接受旧 max_tokens / temperature 的推理系列。
 */
export function isOpenAiReasoningModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return /^(?:openai\/)?(?:o[134](?:[-.]|$)|gpt-5(?:[-.]|$))/.test(m);
}

/**
 * 判断模型是否为具备较长思考链（reasoning_content）的推理模型。
 */
function isThinkingModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return (
    isOpenAiReasoningModel(m) ||
    m.includes('reasoner') ||
    m.includes('deepseek-r1') ||
    m.includes('qwq') ||
    m.includes('thinking') ||
    /qwen[-_]?3(?:[./-]|$)/.test(m)
  );
}

export type ThinkingDisableStrategy = 'enable_thinking' | 'deepseek_thinking' | null;

/**
 * 为默认开启长思考链但支持关闭思考的接口与模型选择官方关闭参数：
 * - DeepSeek 官方（api.deepseek.com）上的非专用推理模型（如 deepseek-flash / deepseek-v4-pro）使用 thinking: { type: 'disabled' }
 * - 硅基流动 / 阿里云百炼 / 魔搭上的 Qwen3 / GLM-4.5~4.6 系列使用 enable_thinking: false
 * 专用思考模型（reasoner / deepseek-r1 / qwq / -thinking）保持原样不误关。
 */
export function getDisableThinkingStrategy(baseUrl: string, model: string): ThinkingDisableStrategy {
  const host = baseUrl.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  if (!m) return null;
  if (m.includes('thinking') || m.includes('reasoner') || m.includes('deepseek-r1') || m.includes('qwq')) {
    return null;
  }

  if (host.includes('api.deepseek.com')) {
    // DeepSeek 文档：deepseek-flash（V4.1-Flash）等新模型默认开启 high 深度思考；总结与追问默认关闭以秒速直出并防超时断连
    if (m.includes('flash') || m.includes('v4')) {
      return 'deepseek_thinking';
    }
    return null;
  }

  const supportsEnableThinking =
    host.includes('siliconflow.cn') ||
    host.includes('siliconflow.com') ||
    host.includes('dashscope.aliyuncs.com') ||
    host.includes('modelscope.cn');
  if (!supportsEnableThinking) return null;

  if (/(?:^|\/)qwen[-_]?3(?:[./-]|$)/.test(m) || /glm-4\.[56]/.test(m)) {
    return 'enable_thinking';
  }
  return null;
}

/**
 * 判断当前接口与模型是否属于「默认开启长思考链导致总结极慢、但支持参数关闭思考以秒速直出」的组合。
 */
export function shouldDisableThinkingByDefault(baseUrl: string, model: string): boolean {
  return getDisableThinkingStrategy(baseUrl, model) !== null;
}

function applyDisableThinkingParam(body: Record<string, unknown>, strategy: ThinkingDisableStrategy): void {
  if (strategy === 'deepseek_thinking') {
    body.thinking = { type: 'disabled' };
  } else if (strategy === 'enable_thinking') {
    body.enable_thinking = false;
  }
}

function stripDisableThinkingParam(body: Record<string, unknown>): boolean {
  let removed = false;
  if ('enable_thinking' in body) {
    delete body.enable_thinking;
    removed = true;
  }
  if ('thinking' in body) {
    delete body.thinking;
    removed = true;
  }
  return removed;
}

/**
 * 从任意响应 JSON 中提取错误信息，兼容 OpenAI `{error:{message}}`、字符串 error
 * 以及部分网关的 `{code, msg}` / `{success:false, message}` 形态。没有错误时返回 undefined。
 */
function extractApiErrorValue(json: unknown): string | undefined {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined;
  const record = json as Record<string, unknown>;
  const err = record.error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object') {
    const errRecord = err as Record<string, unknown>;
    if (typeof errRecord.message === 'string' && errRecord.message.trim()) {
      return errRecord.message.trim();
    }
    if (typeof errRecord.code === 'string' && errRecord.code.trim()) {
      return `错误码 ${errRecord.code.trim()}`;
    }
    if (typeof errRecord.code === 'number') {
      return `错误码 ${errRecord.code}`;
    }
    return '接口返回了未说明原因的错误';
  }

  // 非标准网关：正常帧必带 choices 或 usage，否则检查错误码/消息字段
  const hasChoicesOrUsage = 'choices' in record || 'usage' in record;
  if (hasChoicesOrUsage) return undefined;
  const rawCode = record.code ?? record.status_code ?? record.statusCode;
  const msg =
    typeof record.msg === 'string'
      ? record.msg
      : typeof record.message === 'string'
        ? record.message
        : '';
  const successFailure = record.success === false;
  const codeIsError =
    rawCode !== undefined &&
    rawCode !== null &&
    ![0, 200, '0', '200', 'success', 'ok', 'OK', 'SUCCESS'].includes(rawCode as string | number);
  if (msg && (codeIsError || successFailure)) {
    return codeIsError ? `${msg}（code ${String(rawCode)}）` : msg;
  }
  if (successFailure) return '接口返回 success=false';
  return undefined;
}

/**
 * 解析单条 SSE data 负载，兼容标准 OpenAI 增量帧、推理模型思考帧与报错帧。
 */
export function parseSseDataLine(dataPayload: string): ParsedSseEvent {
  const trimmed = dataPayload.trim();
  if (!trimmed) return {};
  if (trimmed === '[DONE]') return { done: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // data 行不是 [DONE] 也不是 JSON：属于网关错误页/代理报错等异常内容，必须显式报错而不是静默忽略
    return { error: `无法解析的流式数据（非 JSON）：${trimmed.slice(0, 160)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: `无法识别的流式数据：${trimmed.slice(0, 160)}` };
  }

  const json = parsed as {
    choices?: Array<{
      delta?: { content?: string | null; reasoning_content?: string | null };
      message?: { content?: string | null; reasoning_content?: string | null };
      finish_reason?: string | null;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };
  const apiError = extractApiErrorValue(json);
  if (apiError) {
    return { error: apiError };
  }

  const choice = json.choices?.[0];
  const content = choice?.delta?.content ?? choice?.message?.content ?? undefined;
  const reasoning = choice?.delta?.reasoning_content ?? undefined;
  const finishReason =
    typeof choice?.finish_reason === 'string' && choice.finish_reason
      ? choice.finish_reason
      : undefined;
  const usage: TokenUsage | undefined = json.usage
    ? {
        promptTokens: json.usage.prompt_tokens,
        completionTokens: json.usage.completion_tokens,
        totalTokens: json.usage.total_tokens
      }
    : undefined;

  return {
    delta: typeof content === 'string' && content.length > 0 ? content : undefined,
    thinking:
      !(typeof content === 'string' && content.length > 0) &&
      typeof reasoning === 'string' &&
      reasoning.length > 0,
    usage,
    finishReason
  };
}

export type ChatMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessageParam {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatMessageContentPart[];
}

const SAFE_CHAT_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
export const MAX_CHAT_IMAGES_PER_TURN = 4;

/** 构造兼容纯文本与 OpenAI 多模态视觉接口的消息 content；仅放行安全位图 Data URL。 */
export function buildChatTurnContent(
  text: string,
  images?: string[]
): string | ChatMessageContentPart[] {
  const safeImages = (images ?? [])
    .filter((src): src is string => typeof src === 'string' && SAFE_CHAT_IMAGE_DATA_URL.test(src.trim()))
    .map((src) => src.trim())
    .slice(0, MAX_CHAT_IMAGES_PER_TURN);
  if (safeImages.length === 0) return text;
  const promptText = text.trim() || '请结合附带的图片进行分析并回答。';
  return [
    { type: 'text', text: promptText },
    ...safeImages.map((url) => ({ type: 'image_url' as const, image_url: { url } }))
  ];
}

export interface StreamMessagesOptions {
  profile: ModelProfile;
  messages: ChatMessageParam[];
  signal: AbortSignal;
  onDelta: (chunk: string) => void;
  onThinking?: () => void;
  /** 两次收到响应数据之间的最大等待；测试可覆写。 */
  idleTimeoutMs?: number;
}

export interface StreamSummaryOptions {
  profile: ModelProfile;
  systemPrompt: string;
  userPrompt: string;
  signal: AbortSignal;
  onDelta: (chunk: string) => void;
  onThinking?: () => void;
}

export interface StreamSummaryResult {
  usage?: TokenUsage;
  durationMs: number;
  finishReason?: string;
  truncated: boolean;
  /**
   * 仅在确实收到 finish_reason 时才视为「完整结束」。上游中途断流/网关提前关闭而没给
   * finish_reason 时置为 true（additive 字段，不改变 truncated 语义，调用方可据此提示可能不完整）。
   */
  incomplete: boolean;
}

/**
 * 部分兼容接口沿用旧版或各家命名；碰到这些结束原因时表示输出撞到了 max_tokens 上限，
 * 而不是模型自然说完了。未知/缺省值不臆测为截断，避免误报。
 */
export function isTruncatedFinishReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return ['length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens'].includes(
    reason.trim().toLowerCase()
  );
}

export const STREAM_IDLE_TIMEOUT_MS = 90_000;

export class AiRequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiRequestTimeoutError';
  }
}

export async function streamChatCompletion(
  options: StreamSummaryOptions
): Promise<StreamSummaryResult> {
  return streamChatMessages({
    profile: options.profile,
    messages: [
      { role: 'system', content: options.systemPrompt },
      { role: 'user', content: options.userPrompt }
    ],
    signal: options.signal,
    onDelta: options.onDelta,
    onThinking: options.onThinking
  });
}

export async function streamChatMessages(
  options: StreamMessagesOptions
): Promise<StreamSummaryResult> {
  const { profile, messages, signal, onDelta, onThinking } = options;
  const idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const endpoint = resolveChatCompletionsUrl(profile.baseUrl);
  const headers = buildAuthHeaders(profile.baseUrl, profile.apiKey);
  const startedAt = Date.now();
  const model = profile.model.trim();
  const controller = new AbortController();
  let timedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleTimeoutMs);
  };
  const abortFromCaller = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', abortFromCaller, { once: true });
  const timeoutMessage =
    'AI 响应超时：长时间未收到新的内容，已停止等待。请检查网络或接口状态后重试；长视频或推理模型可尝试更快的模型。';

  const requestBody: Record<string, unknown> = {
    model,
    stream: true,
    messages,
    // 让 OpenAI 官方及兼容网关在流式末尾返回 usage（不支持该字段的网关会在下面按 400 文案自动降级重试）
    stream_options: { include_usage: true }
  };

  if (isOpenAiReasoningModel(model)) {
    requestBody.max_completion_tokens = profile.maxTokens;
  } else {
    requestBody.max_tokens = profile.maxTokens;
    // deepseek-reasoner 等部分思考模型不支持/忽略 temperature，但兼容端点允许传；仅对 OpenAI o 系列省略
    if (!model.toLowerCase().includes('reasoner')) {
      requestBody.temperature = profile.temperature;
    }
  }

  const thinkingStrategy = getDisableThinkingStrategy(profile.baseUrl, model);
  applyDisableThinkingParam(requestBody, thinkingStrategy);

  const readErrorBody = async (response: Response): Promise<string> => {
    try {
      return await response.text();
    } catch (err) {
      // 超时/取消发生在读取错误体期间时，必须保持超时/取消分类，不能降级成 HTTP 错误
      if (timedOut) throw new AiRequestTimeoutError(timeoutMessage);
      if (signal.aborted) throw err;
      return '';
    }
  };
  const toNetworkError = (err: unknown): Error => {
    if (timedOut) return new AiRequestTimeoutError(timeoutMessage);
    if (signal.aborted) return err instanceof Error ? err : new Error(String(err));
    const localTip = isLocalEndpoint(profile.baseUrl)
      ? '（请确认本地模型服务已启动，且允许扩展跨域访问）'
      : '（请检查网络环境或代理配置）';
    return new Error(`无法连接到 AI 服务：${err instanceof Error ? err.message : String(err)} ${localTip}`);
  };
  const postChat = async (): Promise<Response> => {
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        signal: controller.signal,
        // 请求携带 API Key 与用户素材：禁止自动跟随重定向，避免被 307/308 转发到第三方主机
        redirect: 'error'
      });
    } catch (err) {
      throw toNetworkError(err);
    }
  };

  try {
    armIdleTimer();
    let response = await postChat();
    // 兼容降级：个别网关不认识 enable_thinking / stream_options，仅当 400 错误文本点名该参数时去掉并重试
    for (let retry = 0; retry < 2 && response.status === 400; retry++) {
      const retryText = await readErrorBody(response);
      let mutated = false;
      if (('enable_thinking' in requestBody || 'thinking' in requestBody) && /thinking/i.test(retryText)) {
        mutated = stripDisableThinkingParam(requestBody);
      } else if ('stream_options' in requestBody && /stream_options|include_usage/i.test(retryText)) {
        delete requestBody.stream_options;
        mutated = true;
      }
      if (!mutated) {
        throw new Error(formatHttpError(400, retryText, profile.baseUrl));
      }
      armIdleTimer();
      response = await postChat();
    }
    armIdleTimer();

    if (!response.ok) {
      const errBody = await readErrorBody(response);
      throw new Error(formatHttpError(response.status, errBody, profile.baseUrl));
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // 兜底兼容不支持 SSE、直接返回 JSON 的中转接口
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      let json: {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        error?: unknown;
      };
      try {
        json = (await response.json()) as typeof json;
      } catch (err) {
        if (timedOut) throw new AiRequestTimeoutError(timeoutMessage);
        throw err;
      }
      const apiError = extractApiErrorValue(json);
      if (apiError) {
        throw new Error(`AI 接口返回错误：${apiError}`);
      }
      const text = json.choices?.[0]?.message?.content ?? '';
      const finishReason = json.choices?.[0]?.finish_reason || undefined;
      if (!text) {
        throw new Error('AI 接口返回了空内容，请检查模型配置。');
      }
      onDelta(text);
      return {
        usage: json.usage
          ? {
              promptTokens: json.usage.prompt_tokens,
              completionTokens: json.usage.completion_tokens,
              totalTokens: json.usage.total_tokens
            }
          : undefined,
        durationMs: Date.now() - startedAt,
        finishReason,
        truncated: isTruncatedFinishReason(finishReason),
        incomplete: finishReason === undefined
      };
    }

    if (!response.body) {
      throw new Error('AI 响应缺少数据流，请重试。');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parser = new SseStreamParser();
    let latestUsage: TokenUsage | undefined;
    let finishReason: string | undefined;
    let emittedAny = false;
    let notifiedThinking = false;
    let sawProgress = false;
    const processEvents = (events: ParsedSseEvent[]): boolean => {
      for (const event of events) {
        if (event.error) {
          throw new Error(`AI 流式返回错误：${event.error}`);
        }
        if (event.usage) latestUsage = event.usage;
        if (event.finishReason) {
          finishReason = event.finishReason;
          sawProgress = true;
        }
        if (event.thinking) {
          // 非空的 reasoning_content 增量属于有效产出，重置空闲计时
          sawProgress = true;
          if (!emittedAny && !notifiedThinking) {
            notifiedThinking = true;
            onThinking?.();
          }
        }
        if (event.delta) {
          emittedAny = true;
          sawProgress = true;
          onDelta(event.delta);
        }
        if (event.done) return true;
      }
      return false;
    };

    try {
      while (true) {
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await reader.read();
        } catch (err) {
          if (timedOut) throw new AiRequestTimeoutError(timeoutMessage);
          if (signal.aborted) throw err;
          throw new Error(
            `AI 流式响应中断：${err instanceof Error ? err.message : String(err)}。请重试。`
          );
        }
        if (read.done) break;
        sawProgress = false;
        if (processEvents(parser.push(decoder.decode(read.value, { stream: true })))) {
          if (!emittedAny) {
            throw new Error('AI 未返回任何文本内容，请确认模型名称正确且接口支持流式输出。');
          }
          return {
            usage: latestUsage,
            durationMs: Date.now() - startedAt,
            finishReason,
            truncated: isTruncatedFinishReason(finishReason),
            incomplete: finishReason === undefined
          };
        }
        // 只有真正产出内容/思考/结束信号才重新计时；心跳注释、空 delta、仅 usage 的帧不续命
        if (sawProgress) armIdleTimer();
      }

      const tailEvents = parser.push(decoder.decode());
      if (processEvents(tailEvents.concat(parser.finish()))) {
        if (!emittedAny) {
          throw new Error('AI 未返回任何文本内容，请确认模型名称正确且接口支持流式输出。');
        }
        return {
          usage: latestUsage,
          durationMs: Date.now() - startedAt,
          finishReason,
          truncated: isTruncatedFinishReason(finishReason),
          incomplete: finishReason === undefined
        };
      }
    } finally {
      clearIdleTimer();
      try {
        await reader.cancel();
      } catch {
        // 流已结束或已中止时取消失败无需处理
      }
      reader.releaseLock();
    }

    if (!emittedAny) {
      throw new Error('AI 未返回任何文本内容，请确认模型名称正确且接口支持流式输出。');
    }

    return {
      usage: latestUsage,
      durationMs: Date.now() - startedAt,
      finishReason,
      truncated: isTruncatedFinishReason(finishReason),
      incomplete: finishReason === undefined
    };
  } finally {
    clearIdleTimer();
    signal.removeEventListener('abort', abortFromCaller);
  }
}

export async function testModelConnection(
  profile: Pick<ModelProfile, 'baseUrl' | 'apiKey' | 'model'>
): Promise<TestConnectionResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  const checks: ConnectionCheck[] = [];
  const suggestedFixes: string[] = [];
  const baseUrl = profile.baseUrl.trim();
  const apiKey = profile.apiKey.trim();
  const model = profile.model.trim();

  const configProblems: string[] = [];
  if (!baseUrl) configProblems.push('缺少 Base URL');
  if (!model) configProblems.push('缺少模型名称');
  if (!apiKey && !isLocalEndpoint(baseUrl)) configProblems.push('缺少 API Key');
  let endpoint = '';
  let endpointError = '';
  if (baseUrl) {
    try {
      endpoint = resolveChatCompletionsUrl(baseUrl);
    } catch (err) {
      endpointError = err instanceof Error ? err.message : String(err);
      configProblems.push('Base URL 格式无效');
    }
  }
  if (configProblems.length > 0) {
    const detail = `${configProblems.join('；')}${endpointError ? `（${endpointError}）` : ''}`;
    checks.push({ id: 'config', label: '配置完整性', status: 'fail', detail });
    return {
      ok: false,
      latencyMs: 0,
      error: `配置检查未通过：${detail}。请先补全或修正后再测试。`,
      checks,
      suggestedFixes: [
        !baseUrl ? '填写服务商控制台提供的 API 地址（Base URL），通常以 /v1 这类版本路径结尾。' : '',
        !model ? '填写服务商控制台中的准确模型 ID（不是展示名称）。' : '',
        !apiKey && !isLocalEndpoint(baseUrl) ? '在服务商控制台创建并复制 API Key；本机 localhost 模型可不填。' : '',
        endpointError ? '检查 Base URL 是否有多余空格、缺 https://，以及是否为合法 URL。' : ''
      ].filter(Boolean)
    };
  }
  checks.push({ id: 'config', label: '配置完整性', status: 'pass', detail: 'Base URL、API Key 与模型名称已填写' });

  try {
    let headers: Record<string, string>;
    try {
      headers = buildAuthHeaders(baseUrl, apiKey);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      checks.push({ id: 'reachable', label: '接口连通', status: 'fail', detail });
      return {
        ok: false,
        latencyMs: 0,
        error: detail,
        checks,
        suggestedFixes: [
          '将 Base URL 改为 HTTPS；仅本机 localhost / 127.0.0.1 可使用 HTTP。',
          '不要把 API Key 粘贴到 Base URL 或模型名称里。'
        ]
      };
    }

    const testBody: Record<string, unknown> = {
      model,
      stream: false,
      messages: [{ role: 'user', content: '请仅回复 OK' }]
    };
    const thinkingStrategy = getDisableThinkingStrategy(profile.baseUrl, model);
    if (thinkingStrategy) {
      applyDisableThinkingParam(testBody, thinkingStrategy);
      testBody.max_tokens = 16;
      testBody.temperature = 0;
    } else if (isOpenAiReasoningModel(model)) {
      testBody.max_completion_tokens = 128;
    } else if (isThinkingModel(model)) {
      testBody.max_tokens = 128;
    } else {
      testBody.max_tokens = 16;
      testBody.temperature = 0;
    }

    let resp: Response;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(testBody),
        signal: controller.signal,
        redirect: 'error'
      });
    } catch (err) {
      if (controller.signal.aborted) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      checks.push({ id: 'reachable', label: '接口连通', status: 'fail', detail: `无法连接到接口：${detail}` });
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `无法连接到 AI 服务：${detail}${isLocalEndpoint(baseUrl) ? '（请确认本地模型服务已启动，且允许扩展跨域访问）' : '（请检查网络环境或代理配置）'}`,
        checks,
        suggestedFixes: [
          '核对 Base URL 的域名与端口是否拼写正确，浏览器能正常访问该服务。',
          '若使用本地模型，请确认服务已启动；若使用代理/VPN，确认它没有拦截该域名。',
          '确认服务商允许当前网络访问，必要时关闭拦截扩展后重试。'
        ]
      };
    }
    checks.push({ id: 'reachable', label: '接口连通', status: 'pass', detail: `已连接到 ${new URL(endpoint).host}` });
    let prefetchedErrorBody: string | undefined;
    if (thinkingStrategy && resp.status === 400) {
      // 只有错误文本确实点名 thinking/enable_thinking 时才认为是不支持该开关；其它 400 直接原样报告
      const retryText = await resp.text();
      if (/thinking/i.test(retryText)) {
        stripDisableThinkingParam(testBody);
        testBody.max_tokens = 128;
        delete testBody.temperature;
        resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(testBody),
          signal: controller.signal,
          redirect: 'error'
        });
      } else {
        // 保留 400 响应体，交给下方统一的 HTTP 错误分支生成结构化诊断，而不是走通用 catch。
        prefetchedErrorBody = retryText;
      }
    }

    const latencyMs = Date.now() - startedAt;

    if (!resp.ok) {
      let errBody = prefetchedErrorBody ?? '';
      if (prefetchedErrorBody === undefined) {
        try {
          errBody = await resp.text();
        } catch (err) {
          // 读取错误体期间超时：交回外层 catch 走“连接超时”分支
          if (controller.signal.aborted) throw err;
        }
      }
      const error = formatHttpError(resp.status, errBody, baseUrl);
      if (resp.status === 401 || resp.status === 403) {
        checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'fail', detail: resp.status === 401 ? 'API Key 未通过身份验证' : '该 API Key 没有访问此接口的权限' });
        suggestedFixes.push(
          '重新复制 API Key，确认没有多余空格、引号或只复制了部分字符。',
          '确认 API Key 属于当前服务商且仍有效，未过期或被撤销。',
          resp.status === 403 ? '检查该密钥是否有权调用此模型/接口，或在服务商处开启相应权限。' : '如密钥已泄露或丢失，在服务商控制台重新生成后再填入。'
        );
      } else if (resp.status === 404) {
        checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'warn', detail: '接口返回 404，未能进入鉴权阶段' });
        checks.push({ id: 'model', label: '模型响应', status: 'fail', detail: '接口路径或模型名称不匹配（HTTP 404）' });
        suggestedFixes.push(
          '检查 Base URL：填服务商给的 API 根地址（如 https://api.example.com/v1），不要填网页地址。',
          '确认模型 ID 与控制台完全一致、拼写和大小写正确，且账户有权访问该模型。',
          '确认服务商支持 OpenAI 兼容的 /chat/completions 接口。'
        );
      } else if (resp.status === 429) {
        checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'pass', detail: '请求已到达模型服务' });
        checks.push({ id: 'reply', label: '模型响应', status: 'warn', detail: '服务商限流或账户额度不足（HTTP 429）' });
        suggestedFixes.push(
          '等待一分钟左右再测试，避免短时间内连续重试。',
          '检查服务商控制台的账户余额、免费额度或当前模型配额。',
          '如共享 API 被限流，换用额度充足的密钥或选择负载较低的模型。'
        );
      } else if (resp.status === 400) {
        checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'pass', detail: '请求已到达模型服务' });
        checks.push({ id: 'model', label: '模型响应', status: 'fail', detail: '模型名称或请求参数被拒绝（HTTP 400）' });
        suggestedFixes.push(
          '确认模型 ID 是服务商支持对话/流式的模型，而不是绘画、向量或已下线模型。',
          /context|token|length/i.test(errBody) ? '测试输入很短仍提示长度，可能是模型上下文参数不兼容，尝试该服务商的其他对话模型。' : '检查服务商是否要求额外的请求参数或不同接口格式。'
        );
      } else {
        checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'warn', detail: `服务端返回 HTTP ${resp.status}，未验证后续步骤` });
        checks.push({ id: 'reply', label: '模型响应', status: 'fail', detail: `服务端异常或网关错误（HTTP ${resp.status}）` });
        suggestedFixes.push(
          '稍后重试；若持续出现 5xx，服务商端可能故障或过载。',
          '检查 Base URL 是否指向了正确的 API 网关，而非网页或代理错误页。'
        );
      }
      return { ok: false, latencyMs, error, checks, suggestedFixes };
    }

    let json: {
      choices?: Array<{ message?: { content?: string } }>;
      error?: unknown;
    };
    try {
      json = (await resp.json()) as typeof json;
    } catch {
      checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'warn', detail: '接口返回了非 JSON 内容，无法确认鉴权结果' });
      checks.push({ id: 'reply', label: '模型响应', status: 'fail', detail: '接口返回的不是 OpenAI 兼容 JSON（可能是网页或错误页）' });
      return {
        ok: false,
        latencyMs,
        error: '接口返回内容无法解析为 JSON，请确认 Base URL 指向 OpenAI 兼容的 API，而不是官网网页。',
        checks,
        suggestedFixes: [
          'Base URL 应是 API 地址（例如 https://api.example.com/v1），不是浏览器里打开的聊天网页地址。',
          '检查是否多填或少填了路径；本扩展会自动补全 /chat/completions。',
          '确认服务商兼容 OpenAI Chat Completions 协议。'
        ]
      };
    }
    const apiError = extractApiErrorValue(json);
    if (apiError) {
      checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'pass', detail: '请求已到达模型服务' });
      checks.push({ id: 'model', label: '模型响应', status: 'fail', detail: `接口返回错误：${apiError}` });
      return {
        ok: false,
        latencyMs,
        error: `AI 接口返回错误：${apiError}`,
        checks,
        suggestedFixes: ['核对模型 ID 和服务商账户状态；若提示参数/上下文问题，尝试其他对话模型。']
      };
    }
    const reply = (json.choices?.[0]?.message?.content ?? '').trim();
    checks.push({ id: 'auth', label: 'API Key 鉴权', status: 'pass', detail: '服务商已接受密钥并处理请求' });
    if (!reply) {
      checks.push({ id: 'model', label: '模型响应', status: 'fail', detail: '接口已响应，但没有返回可用文本内容' });
      return {
        ok: false,
        latencyMs,
        error: 'AI 接口返回了空内容，请检查模型配置。',
        checks,
        suggestedFixes: [
          '确认所选模型是对话模型且支持 Chat Completions；部分推理模型在很小输出预算下只返回思考内容。',
          '确认账户/模型未被限流或停用，或在服务商控制台查看该请求的详细错误。'
        ]
      };
    }
    checks.push({ id: 'model', label: '模型响应', status: 'pass', detail: `模型 ${model} 已接受请求并返回内容` });
    checks.push({ id: 'reply', label: '返回预览', status: 'pass', detail: `收到响应（${latencyMs} ms）` });

    return {
      ok: true,
      latencyMs,
      replyPreview: reply ? reply.slice(0, 60) : '连接成功',
      checks,
      suggestedFixes
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    if (controller.signal.aborted) {
      checks.push({ id: 'reachable', label: '接口连通', status: 'fail', detail: '18 秒内没有完成模型响应' });
      return {
        ok: false,
        latencyMs,
        error: '连接超时（18 秒），请检查接口地址或网络状态。',
        checks,
        suggestedFixes: [
          '检查 Base URL 和网络/代理是否可访问；本地模型请确认服务已启动。',
          '确认服务端没有严重排队或停服，稍后再试或换较轻量的模型。'
        ]
      };
    }
    if (!checks.some((check) => check.id === 'reachable')) {
      checks.push({ id: 'reachable', label: '接口连通', status: 'fail', detail: err instanceof Error ? err.message : String(err) });
    }
    return {
      ok: false,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
      checks,
      suggestedFixes: suggestedFixes.length > 0 ? suggestedFixes : ['根据错误详情检查接口地址、API Key、模型名称与网络后重试。']
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface SubtitleTranslationBatchResult {
  translations: Record<number, string>;
  usage?: TokenUsage;
}

export const TRANSLATION_BATCH_TIMEOUT_MS = 90_000;

/**
 * 批量将原文字幕翻译为自然流畅的简体中文，按编号逐行映射保证不串行。
 */
export async function translateSubtitlesWithModel(
  profile: ModelProfile,
  items: Array<{ index: number; content: string }>,
  signal?: AbortSignal
): Promise<SubtitleTranslationBatchResult> {
  const endpoint = resolveChatCompletionsUrl(profile.baseUrl);
  const headers = buildAuthHeaders(profile.baseUrl, profile.apiKey);
  const model = profile.model.trim();
  const translations: Record<number, string> = {};
  const totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let sawUsage = false;

  const batchSize = 40;
  for (let start = 0; start < items.length; start += batchSize) {
    const slice = items.slice(start, start + batchSize);
    const inputLines = slice.map((item) => `[${item.index}] ${item.content}`).join('\n');

    const body: Record<string, unknown> = {
      model,
      stream: false,
      messages: [
        {
          role: 'system',
          content: withMaterialBoundary(
            '你是专业的视频字幕翻译助手。请将用户提供的带编号字幕翻译为自然、准确的简体中文（若原本已是中文则润色为简洁中文）。必须严格按 "[编号] 译文" 格式逐行输出，保留原编号，不要添加任何解释或额外前后缀。'
          )
        },
        { role: 'user', content: inputLines }
      ]
    };

    if (isOpenAiReasoningModel(model)) {
      body.max_completion_tokens = profile.maxTokens;
    } else {
      body.max_tokens = profile.maxTokens;
      if (!model.toLowerCase().includes('reasoner')) {
        body.temperature = 0.2;
      }
    }

    const thinkingStrategy = getDisableThinkingStrategy(profile.baseUrl, model);
    applyDisableThinkingParam(body, thinkingStrategy);

    const batchController = new AbortController();
    let batchTimedOut = false;
    const onCallerAbort = () => batchController.abort();
    if (signal?.aborted) batchController.abort();
    else signal?.addEventListener('abort', onCallerAbort, { once: true });
    const batchTimer = setTimeout(() => {
      batchTimedOut = true;
      batchController.abort();
    }, TRANSLATION_BATCH_TIMEOUT_MS);
    let json: {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      error?: unknown;
    };
    try {
      let resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: batchController.signal,
        redirect: 'error'
      });
      if (thinkingStrategy && resp.status === 400) {
        // 只有错误文本点名 thinking 才去掉 thinking / enable_thinking 重试，其它 400 不盲目重发
        const retryText = await resp.text();
        if (/thinking/i.test(retryText)) {
          stripDisableThinkingParam(body);
          resp = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: batchController.signal,
            redirect: 'error'
          });
        } else {
          throw new Error(formatHttpError(400, retryText, profile.baseUrl));
        }
      }

      if (!resp.ok) {
        let errBody = '';
        try {
          errBody = await resp.text();
        } catch (err) {
          if (batchTimedOut) throw err;
        }
        throw new Error(formatHttpError(resp.status, errBody, profile.baseUrl));
      }

      json = (await resp.json()) as typeof json;
    } catch (err) {
      if (batchTimedOut) {
        throw new AiRequestTimeoutError(
          `字幕翻译超时（单批等待超过 ${Math.round(TRANSLATION_BATCH_TIMEOUT_MS / 1000)} 秒），请检查网络或切换更快的模型后重试；已完成的批次不会丢失。`
        );
      }
      throw err;
    } finally {
      clearTimeout(batchTimer);
      signal?.removeEventListener('abort', onCallerAbort);
    }

    const apiError = extractApiErrorValue(json);
    if (apiError) {
      throw new Error(`AI 接口返回错误：${apiError}`);
    }

    if (json.usage) {
      const prompt = json.usage.prompt_tokens;
      const completion = json.usage.completion_tokens;
      const total = json.usage.total_tokens;
      if (typeof prompt === 'number' || typeof completion === 'number' || typeof total === 'number') {
        sawUsage = true;
      }
      totalUsage.promptTokens = (totalUsage.promptTokens ?? 0) + (typeof prompt === 'number' ? prompt : 0);
      totalUsage.completionTokens =
        (totalUsage.completionTokens ?? 0) + (typeof completion === 'number' ? completion : 0);
      // 部分网关只给 prompt/completion 不给 total：此时用两者之和补算，避免整批统计被判为 0 而丢弃
      totalUsage.totalTokens =
        (totalUsage.totalTokens ?? 0) +
        (typeof total === 'number'
          ? total
          : (typeof prompt === 'number' ? prompt : 0) + (typeof completion === 'number' ? completion : 0));
    }

    const text = json.choices?.[0]?.message?.content ?? '';
    for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
      const m = /^\s*\[(\d+)\]\s*(.+)$/.exec(rawLine.trim());
      if (m) {
        const idx = Number(m[1]);
        const translated = m[2].trim();
        if (Number.isInteger(idx) && translated) {
          translations[idx] = translated;
        }
      }
    }
  }

  return {
    translations,
    usage: sawUsage ? totalUsage : undefined
  };
}

/**
 * 基于用户的一句粗略想法，调用当前配置的模型生成精准可二次编辑的自定义总结模板。
 * 默认关闭深度思考，追求快速产出结构化 JSON。
 */
export async function generateCustomPromptTemplateWithModel(
  profile: ModelProfile,
  idea: string,
  signal?: AbortSignal
): Promise<GenerateCustomTemplateResult> {
  const trimmedIdea = idea.trim();
  if (!trimmedIdea) {
    return { ok: false, error: '请先输入你想让 AI 怎么总结的粗略想法。' };
  }
  const endpoint = resolveChatCompletionsUrl(profile.baseUrl);
  const headers = buildAuthHeaders(profile.baseUrl, profile.apiKey);
  const model = profile.model.trim();
  const modelLabel = profile.name?.trim() ? `${profile.name} · ${model}` : model;

  const body: Record<string, unknown> = {
    model,
    stream: false,
    messages: [
      {
        role: 'system',
        content: buildTemplateBuilderSystemPrompt()
      },
      {
        role: 'user',
        content: `用户的粗略想法如下：\n${trimmedIdea}\n\n请据此输出严格符合要求的 JSON 对象（label / shortDesc / prompt）。`
      }
    ]
  };

  if (isOpenAiReasoningModel(model)) {
    body.max_completion_tokens = Math.min(Math.max(profile.maxTokens || 2048, 1024), 4096);
  } else {
    body.max_tokens = Math.min(Math.max(profile.maxTokens || 2048, 1024), 4096);
    if (!model.toLowerCase().includes('reasoner')) {
      body.temperature = 0.4;
    }
  }

  const thinkingStrategy = getDisableThinkingStrategy(profile.baseUrl, model);
  applyDisableThinkingParam(body, thinkingStrategy);

  const reqController = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => reqController.abort();
  if (signal?.aborted) reqController.abort();
  else signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    reqController.abort();
  }, 45_000);

  let rawJson: {
    choices?: Array<{ message?: { content?: string } }>;
    error?: unknown;
  };
  try {
    let resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: reqController.signal,
      redirect: 'error'
    });
    if (thinkingStrategy && resp.status === 400) {
      const retryText = await resp.text();
      if (/thinking/i.test(retryText)) {
        stripDisableThinkingParam(body);
        resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: reqController.signal,
          redirect: 'error'
        });
      } else {
        return { ok: false, error: formatHttpError(400, retryText, profile.baseUrl), modelLabel };
      }
    }
    if (!resp.ok) {
      let errBody = '';
      try {
        errBody = await resp.text();
      } catch (err) {
        if (timedOut) throw err;
      }
      return { ok: false, error: formatHttpError(resp.status, errBody, profile.baseUrl), modelLabel };
    }
    rawJson = (await resp.json()) as typeof rawJson;
  } catch (err) {
    if (timedOut) {
      return { ok: false, error: '生成模板超时（超过 45 秒），请稍后重试或切换更快的模型。', modelLabel };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      modelLabel
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }

  const apiError = extractApiErrorValue(rawJson);
  if (apiError) {
    return { ok: false, error: `AI 接口返回错误：${apiError}`, modelLabel };
  }

  const content = rawJson.choices?.[0]?.message?.content ?? '';
  const parsed = parseGeneratedCustomTemplateResponse(content);
  if (!parsed) {
    return {
      ok: false,
      error: '模型未返回符合格式的模板内容（需包含 label / shortDesc / prompt JSON），请重试或换更清楚的描述。',
      modelLabel
    };
  }

  return {
    ok: true,
    template: parsed,
    modelLabel
  };
}
