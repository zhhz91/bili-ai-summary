import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiRequestTimeoutError,
  buildChatTurnContent,
  MAX_CHAT_IMAGES_PER_TURN,
  parseSseDataLine,
  resolveChatCompletionsUrl,
  streamChatMessages,
  testModelConnection,
  translateSubtitlesWithModel
} from '../src/background/llm';
import type { ModelProfile } from '../src/shared/types';

const encoder = new TextEncoder();

function makeProfile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'p1',
    name: 'test',
    providerId: 'custom',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'test-key',
    model: 'deepseek-chat',
    temperature: 0.3,
    maxTokens: 2048,
    ...overrides
  };
}

function sseResponse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('URL 规范化保留查询串（Azure 等）', () => {
  it('已是 /chat/completions 且带 api-version 时不再重复拼接', () => {
    const azure =
      'https://my.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-06-01';
    expect(resolveChatCompletionsUrl(azure)).toBe(azure);
    expect(resolveChatCompletionsUrl(`${azure}&x=1`)).toBe(`${azure}&x=1`);
  });

  it('仅在域名/带查询串的域名补全 /v1/chat/completions 且保留查询串', () => {
    expect(resolveChatCompletionsUrl('https://api.example.com?x=1')).toBe(
      'https://api.example.com/v1/chat/completions?x=1'
    );
    expect(resolveChatCompletionsUrl('https://api.example.com/?x=1')).toBe(
      'https://api.example.com/v1/chat/completions?x=1'
    );
  });

  it('带路径和查询串的 Base URL 在路径末尾追加 /chat/completions，查询串留在最后', () => {
    expect(resolveChatCompletionsUrl('https://api.example.com/v1?api-version=1')).toBe(
      'https://api.example.com/v1/chat/completions?api-version=1'
    );
    expect(resolveChatCompletionsUrl('https://api.example.com/v1/?api-version=1')).toBe(
      'https://api.example.com/v1/chat/completions?api-version=1'
    );
  });
});

describe('parseSseDataLine 显式错误帧不再被吞', () => {
  it('error 为字符串或对象都能提取', () => {
    expect(parseSseDataLine('{"error":"rate limit"}').error).toBe('rate limit');
    expect(parseSseDataLine('{"error":{"message":"bad key","code":401}}').error).toBe('bad key');
  });

  it('非 JSON / 非对象负载返回 error 而不是空事件', () => {
    for (const raw of ['<html>502 Bad Gateway</html>', 'not-json-at-all', '"just a string"', '123']) {
      const evt = parseSseDataLine(raw);
      expect(evt.error, raw).toBeTruthy();
      expect(evt.error).toMatch(/无法识别|无法解析/);
    }
  });

  it('无 choices 的业务错误对象（code+msg）报错，正常成功码不误报', () => {
    const err = parseSseDataLine('{"code":500,"msg":"internal busy"}');
    expect(err.error).toContain('internal busy');
    const err2 = parseSseDataLine('{"success":false,"message":"quota exhausted"}');
    expect(err2.error).toContain('quota exhausted');
    const ok = parseSseDataLine('{"code":0,"msg":"ok"}');
    expect(ok.error).toBeUndefined();
    const normal = parseSseDataLine('{"choices":[{"delta":{"content":"hi"}}]}');
    expect(normal.error).toBeUndefined();
    expect(normal.delta).toBe('hi');
  });
});

describe('流式错误帧 / 非 JSON data 帧', () => {
  it('流中显式 error 字符串帧抛错，不把半截总结当完成', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"半截"}}]}\n\n',
          'data: {"error":"rate limit exceeded"}\n\n',
          'data: [DONE]\n\n'
        ])
      )
    );
    const deltas: string[] = [];
    await expect(
      streamChatMessages({
        profile: makeProfile(),
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onDelta: (d) => deltas.push(d)
      })
    ).rejects.toThrow('AI 流式返回错误：rate limit exceeded');
    expect(deltas.join('')).toBe('半截');
  });

  it('流中非 JSON data 帧（HTML 502 等）抛错', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"半截"}}]}\n\n',
          'data: <html>502 Bad Gateway</html>\n\n',
          'data: [DONE]\n\n'
        ])
      )
    );
    await expect(
      streamChatMessages({
        profile: makeProfile(),
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onDelta: () => undefined
      })
    ).rejects.toThrow(/AI 流式返回错误：.*无法解析/);
  });
});

describe('finish_reason 缺失标注为 incomplete（additive）', () => {
  it('只有 [DONE] 没有 finish_reason：truncated=false 但 incomplete=true', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(['data: {"choices":[{"delta":{"content":"正文"}}]}\n\n', 'data: [DONE]\n\n'])
      )
    );
    const result = await streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(result.finishReason).toBeUndefined();
    expect(result.truncated).toBe(false);
    expect(result.incomplete).toBe(true);
  });

  it('干净 EOF 且没有 finish_reason：incomplete=true', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse(['data: {"choices":[{"delta":{"content":"正文"}}]}\n\n']))
    );
    const result = await streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(result.incomplete).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('finish_reason=stop 时不误报 incomplete', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"正文"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n'
        ])
      )
    );
    const result = await streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(result.incomplete).toBe(false);
  });

  it('非流式 JSON 回退缺 finish_reason 同样标注 incomplete', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ choices: [{ message: { content: '完整正文' } }] }))
    );
    const result = await streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(result.incomplete).toBe(true);
    expect(result.truncated).toBe(false);
  });
});

describe('非流式 200 响应中的 error 对象', () => {
  it('error 为对象时抛错', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { message: 'quota exceeded' } }))
    );
    await expect(
      streamChatMessages({
        profile: makeProfile(),
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onDelta: () => undefined
      })
    ).rejects.toThrow('AI 接口返回错误：quota exceeded');
  });

  it('error 为字符串时抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'bad key' })));
    await expect(
      streamChatMessages({
        profile: makeProfile(),
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onDelta: () => undefined
      })
    ).rejects.toThrow('AI 接口返回错误：bad key');
  });
});

describe('空闲超时只由有效增量/完成事件重置', () => {
  function heartbeatResponse(init?: RequestInit): Response {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{}}]}\n\n'));
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":0,"total_tokens":1}}\n\n'
              )
            );
          } catch {
            // 流可能已关闭
          }
        }, 20);
        init?.signal?.addEventListener('abort', () => {
          clearInterval(timer);
          try {
            controller.error(new DOMException('Aborted', 'AbortError'));
          } catch {
            // ignore
          }
        });
      }
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  it('心跳/空 delta/usage 帧不能为挂死流续命', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => heartbeatResponse(init))
    );
    const promise = streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined,
      idleTimeoutMs: 50
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(AiRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });

  it('有效正文增量会重置空闲计时器，慢而持续的流不会被误杀', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const schedule: Array<[number, string]> = [
              [20, 'data: {"choices":[{"delta":{"content":"A"}}]}\n\n'],
              [40, 'data: {"choices":[{"delta":{"content":"B"},"finish_reason":"stop"}]}\n\n'],
              [60, 'data: [DONE]\n\n']
            ];
            for (const [at, chunk] of schedule) {
              setTimeout(() => {
                try {
                  controller.enqueue(encoder.encode(chunk));
                } catch {
                  // ignore
                }
              }, at);
            }
            setTimeout(() => {
              try {
                controller.close();
              } catch {
                // ignore
              }
            }, 65);
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // ignore
              }
            });
          }
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        });
      })
    );
    const deltas: string[] = [];
    const promise = streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
      idleTimeoutMs: 50
    });
    await vi.advanceTimersByTimeAsync(120);
    const result = await promise;
    expect(deltas).toEqual(['A', 'B']);
    expect(result.finishReason).toBe('stop');
    expect(result.incomplete).toBe(false);
  });
});

describe('超时后读取错误体仍保持超时分类', () => {
  it('非 2xx 响应的错误体读取期间超时，抛 AiRequestTimeoutError 而非 HTTP 错误', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // ignore
              }
            });
          }
        });
        return new Response(body, { status: 500 });
      })
    );
    const promise = streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined,
      idleTimeoutMs: 50
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(AiRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(80);
    await assertion;
  });
});

describe('enable_thinking 与 stream_options 的 400 重试', () => {
  const thinkingProfile = () =>
    makeProfile({ baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-8B' });

  function captureBodies() {
    const bodies: Array<Record<string, unknown>> = [];
    return bodies;
  }

  it('与 enable_thinking 无关的 400 不重试，直接报错并带服务端详情', async () => {
    const bodies = captureBodies();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ error: { message: 'invalid temperature value' } }, 400);
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      streamChatMessages({
        profile: thinkingProfile(),
        messages: [{ role: 'user', content: 'x' }],
        signal: new AbortController().signal,
        onDelta: () => undefined
      })
    ).rejects.toThrow('AI 请求失败（HTTP 400）：invalid temperature value');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodies[0].enable_thinking).toBe(false);
  });

  it('错误体点名 enable_thinking 时去掉该字段重试一次', async () => {
    const bodies = captureBodies();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return jsonResponse(
          { error: { message: 'Unrecognized request argument supplied: enable_thinking' } },
          400
        );
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await streamChatMessages({
      profile: thinkingProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(result.finishReason).toBe('stop');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0].enable_thinking).toBe(false);
    expect(bodies[0].stream_options).toEqual({ include_usage: true });
    expect('enable_thinking' in bodies[1]).toBe(false);
    expect(bodies[1].stream_options).toEqual({ include_usage: true });
  });

  it('错误体点名 stream_options 时仅去掉 stream_options 重试', async () => {
    const bodies = captureBodies();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return jsonResponse({ error: { message: 'Unsupported parameter: stream_options' } }, 400);
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);
    await streamChatMessages({
      profile: thinkingProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[1].enable_thinking).toBe(false);
    expect('stream_options' in bodies[1]).toBe(false);
  });

  it('两项都被点名时最多各去掉一次后成功', async () => {
    const bodies = captureBodies();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return jsonResponse({ error: { message: 'unknown field enable_thinking' } }, 400);
      }
      if (bodies.length === 2) {
        return jsonResponse({ error: { message: 'include_usage is not supported' } }, 400);
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await streamChatMessages({
      profile: thinkingProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(result.finishReason).toBe('stop');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect('enable_thinking' in bodies[1]).toBe(false);
    expect(bodies[1].stream_options).toEqual({ include_usage: true });
    expect('enable_thinking' in bodies[2]).toBe(false);
    expect('stream_options' in bodies[2]).toBe(false);
  });

  it('请求体默认携带 stream_options.include_usage，且所有云端 fetch 使用 redirect:error', async () => {
    const inits: RequestInit[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      inits.push(init ?? {});
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        'data: [DONE]\n\n'
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await streamChatMessages({
      profile: makeProfile(),
      messages: [{ role: 'user', content: 'x' }],
      signal: new AbortController().signal,
      onDelta: () => undefined
    });
    expect(JSON.parse(String(inits[0].body)).stream_options).toEqual({ include_usage: true });
    expect(inits[0].redirect).toBe('error');
    expect(result.usage).toEqual({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
  });

  it('testModelConnection 与 translateSubtitlesWithModel 同样禁止重定向', async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        inits.push(init ?? {});
        if (String(init?.body).includes('"stream":false') && String(init?.body).includes('请仅回复 OK')) {
          return jsonResponse({ choices: [{ message: { content: 'OK' } }] });
        }
        return jsonResponse({ choices: [{ message: { content: '[0] 你好' } }] });
      })
    );
    const conn = await testModelConnection(makeProfile());
    expect(conn.ok).toBe(true);
    const translated = await translateSubtitlesWithModel(makeProfile(), [{ index: 0, content: 'hi' }]);
    expect(translated.translations[0]).toBe('你好');
    expect(inits.length).toBe(2);
    for (const init of inits) expect(init.redirect).toBe('error');
  });
});

describe('翻译 usage 汇总完整性', () => {
  it('某批缺少 total_tokens 时用 prompt+completion 补算，不吞掉其他批次', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call++;
        if (call === 1) {
          return jsonResponse({
            choices: [{ message: { content: '[0] 译0' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2 }
          });
        }
        return jsonResponse({
          choices: [{ message: { content: '[40] 译40' } }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 7 }
        });
      })
    );
    const items = Array.from({ length: 41 }, (_, i) => ({ index: i, content: `line-${i}` }));
    const result = await translateSubtitlesWithModel(makeProfile(), items);
    expect(result.translations[0]).toBe('译0');
    expect(result.translations[40]).toBe('译40');
    expect(result.usage).toEqual({ promptTokens: 15, completionTokens: 3, totalTokens: 19 });
  });

  it('响应中没有 usage 时保持 undefined', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ choices: [{ message: { content: '[0] 你好' } }] }))
    );
    const result = await translateSubtitlesWithModel(makeProfile(), [{ index: 0, content: 'hi' }]);
    expect(result.usage).toBeUndefined();
  });
});

describe('多模态带图追问（buildChatTurnContent 与纯文本模型报错提示）', () => {
  const pngUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const jpgUrl = 'data:image/jpeg;base64,/9j/4AAQ=';

  it('无图或仅含非安全/SVG URL 时退化为纯文本 string', () => {
    expect(buildChatTurnContent('什么是微分？')).toBe('什么是微分？');
    expect(
      buildChatTurnContent('看图', [
        'https://evil.example/a.png',
        'javascript:alert(1)',
        'data:image/svg+xml;base64,PHN2Zz4='
      ])
    ).toBe('看图');
  });

  it('有合法位图时生成 OpenAI image_url 多模态数组，空文字补默认提示且上限 4 张', () => {
    const content = buildChatTurnContent('   ', [pngUrl, jpgUrl, pngUrl, jpgUrl, pngUrl]);
    expect(Array.isArray(content)).toBe(true);
    const parts = content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts[0]).toEqual({ type: 'text', text: '请结合附带的图片进行分析并回答。' });
    expect(parts.length).toBe(1 + MAX_CHAT_IMAGES_PER_TURN);
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: pngUrl } });
  });

  it('纯文本模型返回 400 多模态不支持错误时给出切换到 deepseek-flash 等识图模型的提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { message: 'unknown variant `image_url`, expected `text`' } },
          400
        )
      )
    );
    await expect(
      streamChatMessages({
        profile: makeProfile({ model: 'deepseek-chat' }),
        messages: [{ role: 'user', content: buildChatTurnContent('这是什么？', [pngUrl]) }],
        signal: new AbortController().signal,
        onDelta: () => undefined
      })
    ).rejects.toThrow(/不支持图片输入[\s\S]*deepseek-flash/);
  });

  it('DeepSeek 官方 deepseek-flash 默认下发 thinking: { type: disabled }，且遇到不支持报错时自动剥离重试', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return jsonResponse({ error: { message: 'unknown field `thinking`' } }, 400);
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"总结完成"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n'
        ]);
      })
    );
    const deltas: string[] = [];
    await streamChatMessages({
      profile: makeProfile({
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash'
      }),
      messages: [{ role: 'user', content: '总结视频' }],
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d)
    });
    expect(deltas.join('')).toBe('总结完成');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0].thinking).toEqual({ type: 'disabled' });
    expect(sentBodies[0].enable_thinking).toBeUndefined();
    expect(sentBodies[1].thinking).toBeUndefined();
  });
});
