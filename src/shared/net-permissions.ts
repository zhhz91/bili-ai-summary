import type { WhisperMirrorMode } from './types';

/**
 * 扩展只常驻申请 B 站与音视频 CDN 的权限。
 * 用户配置的模型接口、语音接口以及 Whisper 下载源，改为在明确点击时按域名申请。
 */
export interface HostAccessResult {
  granted: boolean;
  /** 本次需要考虑的权限模式（已去重）。 */
  origins: string[];
  /** 用户拒绝或申请失败时，未获授权的模式。 */
  missing: string[];
  error?: string;
}

function isValidHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  return hostname.split('.').every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  );
}

/**
 * 把接口地址转换为 Chrome 扩展权限匹配模式。
 * 匹配模式不写端口，因此 http://localhost:11434 会生成 http://localhost/*。
 * 仅 HTTPS 与回环 HTTP（localhost / 127.0.0.1）可用于接口；明文 HTTP 可能泄露
 * API Key 与视频内容，其他协议、内网域名与 IPv6 字面量一律返回 null。
 */
export function permissionPatternFromUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!isValidHostname(hostname)) return null;
  if (parsed.protocol === 'http:' && hostname !== 'localhost' && hostname !== '127.0.0.1') {
    return null;
  }
  return `${parsed.protocol}//${hostname}/*`;
}

/**
 * 接口地址的安全门：云端请求只允许 HTTPS，仅本机调试允许回环 HTTP。
 * 返回 null 表示可发送；否则返回可直接显示给用户的原因。
 * 空字符串与畸形 URL 返回 null，由各调用方现有的必填/格式校验处理。
 */
export function insecureEndpointReason(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const isLoopbackHttp = parsed.protocol === 'http:' &&
    (hostname === 'localhost' || hostname === '127.0.0.1');
  if (parsed.protocol === 'https:' || isLoopbackHttp) return null;
  if (parsed.protocol === 'http:') {
    return `接口地址 ${hostname} 使用不安全的明文 HTTP。API Key、视频字幕与笔记内容可能被窃听，请改用 HTTPS；只有本机调试可使用 http://localhost 或 http://127.0.0.1。`;
  }
  return `接口地址仅支持 HTTPS（本机调试可用回环 HTTP），当前协议 ${parsed.protocol} 不受支持。`;
}

/** 把多个地址转换为去重后的权限模式，忽略无法请求的主机权限的地址。 */
export function permissionPatternsForUrls(
  urls: Array<string | null | undefined>
): string[] {
  const patterns: string[] = [];
  for (const raw of urls) {
    const pattern = permissionPatternFromUrl(raw);
    if (pattern && !patterns.includes(pattern)) patterns.push(pattern);
  }
  return patterns;
}

/**
 * Whisper 权重由 transformers.js 从远程下载，官方源可能重定向到 HuggingFace CDN。
 * 同时申请主域与需要的 CDN 子域，避免只授权主域后下载在重定向处失败。
 */
export function whisperDownloadPatterns(mode: WhisperMirrorMode = 'mirror'): string[] {
  if (mode === 'official') {
    return [
      'https://huggingface.co/*',
      'https://*.huggingface.co/*',
      'https://*.hf.co/*'
    ];
  }
  return ['https://hf-mirror.com/*', 'https://*.hf-mirror.com/*'];
}

/**
 * 必须在用户手势的调用栈内尽快调用（前面不要先 await 其他异步操作）。
 * chrome.permissions.request 会同步发起，浏览器只对尚未授权的来源弹出确认。
 */
export async function requestHostAccess(
  patterns: Array<string | null | undefined>
): Promise<HostAccessResult> {
  const origins = [...new Set(patterns.filter((item): item is string => Boolean(item)))];
  if (origins.length === 0) {
    return { granted: true, origins, missing: [] };
  }

  try {
    const granted = await chrome.permissions.request({ origins });
    if (granted) return { granted: true, origins, missing: [] };
    return {
      granted: false,
      origins,
      missing: origins,
      error: '用户拒绝了权限申请或浏览器未授权'
    };
  } catch (err) {
    return {
      granted: false,
      origins,
      missing: origins,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export function formatHostAccessError(purpose: string, access: HostAccessResult): string {
  const targets = (access.missing.length > 0 ? access.missing : access.origins).join('、');
  const detail = access.error ? `（${access.error}）` : '';
  return `${purpose}需要访问 ${targets}，但未获得浏览器授权${detail}。请再次点击按钮，并在弹窗中选择“允许”。`;
}
