import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamChatMessages, testModelConnection } from '../src/background/llm';
import { testAsrConnection, transcribeAudioBlob } from '../src/background/asr';
import type { AsrConfig, ModelProfile } from '../src/shared/types';

function profile(baseUrl: string): ModelProfile {
  return {
    id: 'p1',
    name: 'unsafe',
    providerId: 'custom',
    baseUrl,
    apiKey: 'sk-must-not-leak',
    model: 'test-model',
    temperature: 0.3,
    maxTokens: 1024
  };
}

function asr(baseUrl: string): AsrConfig {
  return {
    enabled: true,
    presetId: 'custom',
    baseUrl,
    apiKey: 'sk-must-not-leak',
    model: 'whisper-1',
    language: 'zh',
    enableVadTimestamps: false
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('接口传输层拒绝明文外发', () => {
  it('模型总结、连接测试、语音转写都在 fetch 之前拦截局域网或公网 HTTP', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    for (const baseUrl of ['http://192.168.1.8:11434/v1', 'http://api.example.com/v1']) {
      await expect(
        streamChatMessages({
          profile: profile(baseUrl),
          messages: [{ role: 'user', content: 'hello' }]
        } as Parameters<typeof streamChatMessages>[0])
      ).rejects.toThrow(/明文 HTTP/);

      const modelTest = await testModelConnection(profile(baseUrl));
      expect(modelTest.ok).toBe(false);
      expect(modelTest.error).toContain('明文 HTTP');

      const asrTest = await testAsrConnection(asr(baseUrl));
      expect(asrTest.ok).toBe(false);
      expect(asrTest.error).toContain('明文 HTTP');

      await expect(
        transcribeAudioBlob(asr(baseUrl), new Blob(['not-real-audio']))
      ).rejects.toThrow(/明文 HTTP/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('非 HTTP(S) 协议同样在传输层被拒绝', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      streamChatMessages({
        profile: profile('ftp://example.com/v1'),
        messages: [{ role: 'user', content: 'hello' }]
      } as Parameters<typeof streamChatMessages>[0])
    ).rejects.toThrow(/不受支持/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
