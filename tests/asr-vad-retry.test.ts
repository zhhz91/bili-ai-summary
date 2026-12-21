import { afterEach, describe, expect, it, vi } from 'vitest';
import { transcribeVadSlices } from '../src/background/asr';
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

const slices: VadAudioSlice[] = [{ startSec: 12.5, endSec: 18, wavBase64: 'UklGRg==' }];

const okJson = (text: string) =>
  new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('VAD 分段转写失败不会静默吞字幕', () => {
  it('偶发网络错误自动重试，成功后回填该段真实起止时间', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('temporary network failure'))
      .mockRejectedValueOnce(new TypeError('temporary network failure'))
      .mockResolvedValueOnce(okJson('第二段课堂内容'));
    vi.stubGlobal('fetch', fetchMock);

    const promise = transcribeVadSlices(asr, slices);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await promise;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.hasTimestamps).toBe(true);
    expect(result.segments).toEqual([{ from: 12.5, to: 18, content: '第二段课堂内容' }]);
  });

  it('连续 503 重试耗尽时显式报错并带段号，而不是返回空转写', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response('upstream busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = transcribeVadSlices(asr, slices);
    const assertion = expect(promise).rejects.toThrow('语音转写第 1/1 段失败（HTTP 503，已重试 3 次）');
    await vi.advanceTimersByTimeAsync(3000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('所有分段成功但均为空文本时明确报未识别人声，不返回伪成功', async () => {
    const fetchMock = vi.fn(async () => okJson('<|BGM|>   '));
    vi.stubGlobal('fetch', fetchMock);

    await expect(transcribeVadSlices(asr, slices)).rejects.toThrow(
      '语音转写完成，但未在音频中识别出有效人声台词（可能为纯音乐或静音视频）。'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
