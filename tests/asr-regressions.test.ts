import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveTranscriptionsUrl,
  testAsrConnection,
  transcribeAudioBlob,
  transcribeVadSlices
} from '../src/background/asr';
import type { AsrConfig, VadAudioSlice } from '../src/shared/types';

const asr: AsrConfig = {
  enabled: true,
  presetId: 'custom',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'test-key',
  model: 'SenseVoiceSmall',
  language: 'zh',
  enableVadTimestamps: true
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('resolveTranscriptionsUrl 查询串处理', () => {
  it('带查询串的 Base URL 保留查询串并只在路径部分追加', () => {
    expect(resolveTranscriptionsUrl('https://api.example.com/v1/audio/transcriptions?x=1')).toBe(
      'https://api.example.com/v1/audio/transcriptions?x=1'
    );
    expect(resolveTranscriptionsUrl('https://api.example.com/v1?api-version=1')).toBe(
      'https://api.example.com/v1/audio/transcriptions?api-version=1'
    );
    expect(resolveTranscriptionsUrl('https://api.example.com?api-version=1')).toBe(
      'https://api.example.com/v1/audio/transcriptions?api-version=1'
    );
  });
});

describe('testAsrConnection 200 非 JSON / HTML 不能报成功', () => {
  it('200 HTML 响应返回 ok=false 并保留在业务字段中', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<html><body>请先登录</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' }
          })
      )
    );
    const res = await testAsrConnection(asr);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('非 JSON');
  });

  it('200 纯文本响应返回 ok=false', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('OK', { status: 200, headers: { 'content-type': 'text/plain' } }))
    );
    const res = await testAsrConnection(asr);
    expect(res.ok).toBe(false);
  });

  it('200 JSON 对象但缺少转写字段 / 带 error 都不能报成功', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
      )
    );
    const res = await testAsrConnection(asr);
    expect(res.ok).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'model not found' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
      )
    );
    const res2 = await testAsrConnection(asr);
    expect(res2.ok).toBe(false);
    expect(res2.error).toContain('model not found');
  });

  it('200 合法转写 JSON 仍报成功，且探测请求禁止重定向', async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        inits.push(init ?? {});
        return new Response(JSON.stringify({ text: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      })
    );
    const res = await testAsrConnection(asr);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    expect(inits.length).toBe(1);
    expect(inits[0].redirect).toBe('error');
  });
});

describe('整段 ASR 重试与切片一致', () => {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });

  it('429 后自动重试成功，请求禁止重定向', async () => {
    vi.useFakeTimers();
    const inits: RequestInit[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      inits.push(init ?? {});
      if (inits.length === 1) return new Response('rate limited', { status: 429 });
      return new Response(JSON.stringify({ text: '整段转写结果' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const promise = transcribeAudioBlob(asr, blob);
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.hasTimestamps).toBe(false);
    expect(result.segments).toEqual([{ from: 0, to: 0, content: '整段转写结果' }]);
    expect(inits[0].redirect).toBe('error');
  });

  it('503 连续重试耗尽后显式报错并带重试次数', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('upstream busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = transcribeAudioBlob(asr, blob);
    const assertion = expect(promise).rejects.toThrow(
      '语音转写接口失败（HTTP 503，已重试 3 次）：upstream busy'
    );
    await vi.advanceTimersByTimeAsync(6000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('400 不重试，直接报错', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('bad request', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = transcribeAudioBlob(asr, blob);
    const assertion = expect(promise).rejects.toThrow('语音转写接口失败（HTTP 400）：bad request');
    await vi.advanceTimersByTimeAsync(6000);
    await assertion;
    // 整段转写按格式档位降级：verbose_with_granularity -> verbose_only -> plain 共 3 次，均不重试
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('切片重试在 abort 时立即停止', () => {
  it('取消信号触发后不再继续重试', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const slices: VadAudioSlice[] = [{ startSec: 0, endSec: 5, wavBase64: 'UklGRg==' }];
    const promise = transcribeVadSlices(asr, slices, controller.signal);
    const assertion = expect(promise).rejects.toThrow(/Aborted|已取消/);
    await vi.advanceTimersByTimeAsync(200);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
