import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { pipelineMock, stopperInstances } = vi.hoisted(() => ({
  pipelineMock: vi.fn(),
  stopperInstances: [] as Array<{ interrupted: boolean; interrupt: () => void }>
}));

vi.mock('@huggingface/transformers', () => {
  class FakeInterruptableStoppingCriteria {
    interrupted = false;
    constructor() {
      stopperInstances.push(this);
    }
    interrupt() {
      this.interrupted = true;
    }
  }
  return {
    env: { backends: { onnx: { wasm: {} } } },
    pipeline: pipelineMock,
    InterruptableStoppingCriteria: FakeInterruptableStoppingCriteria
  };
});

vi.mock('onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url', () => ({
  default: 'ort-wasm-simd-threaded.asyncify.wasm'
}));

import { LOCAL_WHISPER_MODELS } from '../src/shared/presets';
import {
  clearWebgpuFallbackMemory,
  disposeCachedWhisperPipeline,
  downloadBrowserWhisperModel,
  normalizeWhisperSegments,
  pickEffectiveRuntimeChoice,
  rememberWebgpuFallback,
  transcribeAudioWithBrowserWhisper
} from '../src/shared/local-whisper';

let decodeCount = 0;

class FakeAudioContext {
  async decodeAudioData(): Promise<{ duration: number }> {
    decodeCount++;
    return { duration: 0.5 };
  }
  async close(): Promise<void> {
    return undefined;
  }
}

class FakeOfflineAudioContext {
  destination = {};
  constructor(_channels: number, _length: number, _sampleRate: number) {
    void _channels;
    void _length;
    void _sampleRate;
  }
  createBufferSource() {
    return { buffer: null as unknown, connect() {}, start() {} };
  }
  async startRendering() {
    return { getChannelData: () => new Float32Array(8000) };
  }
}

type PipeImpl = (audio: Float32Array, opts: Record<string, unknown>) => Promise<unknown>;

function makePipe(impl?: PipeImpl) {
  const fn = vi.fn(
    impl ??
      (async () => ({
        chunks: [{ text: ' 你好 世界 ', timestamp: [0, 1.5] }]
      }))
  );
  const disposable = fn as unknown as { dispose: () => Promise<void> };
  disposable.dispose = vi.fn(async () => undefined);
  return fn;
}

function gpuNavigator() {
  return {
    gpu: {
      requestAdapter: async () => ({
        features: { has: () => true },
        info: { description: 'FakeGPU', vendor: '', architecture: '' }
      })
    },
    storage: { estimate: async () => undefined }
  };
}

beforeEach(async () => {
  pipelineMock.mockReset();
  clearWebgpuFallbackMemory();
  await disposeCachedWhisperPipeline();
  stopperInstances.length = 0;
  decodeCount = 0;
  vi.stubGlobal('window', { AudioContext: FakeAudioContext });
  vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
  vi.stubGlobal('navigator', gpuNavigator());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const smallSpec = LOCAL_WHISPER_MODELS.find((m) => m.id === 'small')!;
const tinySpec = LOCAL_WHISPER_MODELS.find((m) => m.id === 'tiny')!;

describe('normalizeWhisperSegments 缺失结束时间戳不伪造 +2s', () => {
  it('end 为 null/缺失/早于起点时以起点兜底，不产生 start+2', () => {
    expect(
      normalizeWhisperSegments({
        chunks: [
          { text: ' 第一段 ', timestamp: [0, 1.5] },
          { text: '缺失结束', timestamp: [2, null] },
          { text: '无时间戳字段', timestamp: [3, undefined as unknown as number | null] },
          { text: '倒序结束', timestamp: [5, 4] }
        ]
      })
    ).toEqual([
      { from: 0, to: 1.5, content: '第一段' },
      { from: 2, to: 2, content: '缺失结束' },
      { from: 3, to: 3, content: '无时间戳字段' },
      { from: 5, to: 5, content: '倒序结束' }
    ]);
  });

  it('非有限数值/空文本/无 chunks 安全处理', () => {
    expect(
      normalizeWhisperSegments({
        chunks: [
          { text: '   ', timestamp: [0, 1] },
          { text: 'NaN', timestamp: [Number.NaN, Number.POSITIVE_INFINITY] }
        ]
      })
    ).toEqual([{ from: 0, to: 0, content: 'NaN' }]);
    expect(normalizeWhisperSegments(null)).toEqual([]);
    expect(normalizeWhisperSegments({ text: 'only text' })).toEqual([]);
  });
});

describe('WebGPU 回退记忆', () => {
  const hw = { webgpuAvailable: true, shaderF16Available: true, deviceLabel: 'G' };

  it('记入回退后该模型走 wasm，其他模型/清空后恢复 webgpu', () => {
    expect(pickEffectiveRuntimeChoice(smallSpec, hw)).toEqual({
      device: 'webgpu',
      dtype: smallSpec.webgpuDtype
    });
    rememberWebgpuFallback(smallSpec.repoId);
    expect(pickEffectiveRuntimeChoice(smallSpec, hw)).toEqual({
      device: 'wasm',
      dtype: smallSpec.wasmDtype
    });
    expect(pickEffectiveRuntimeChoice(tinySpec, hw).device).toBe('webgpu');
    clearWebgpuFallbackMemory();
    expect(pickEffectiveRuntimeChoice(smallSpec, hw).device).toBe('webgpu');
    expect(
      pickEffectiveRuntimeChoice(smallSpec, { ...hw, webgpuAvailable: false })
    ).toEqual({ device: 'wasm', dtype: smallSpec.wasmDtype });
  });

  it('首次转写 WebGPU 失败回退 WASM 后，第二次直接复用同一管道不再重建', async () => {
    const calls: Array<{ device: string; dtype: string }> = [];
    const pipe = makePipe();
    pipelineMock.mockImplementation(async (_task: string, _repo: string, opts: Record<string, unknown>) => {
      calls.push({ device: String(opts.device), dtype: String(opts.dtype) });
      if (opts.device === 'webgpu') throw new Error('WebGPU init failed');
      return pipe;
    });

    const first = await transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1, 2, 3]),
      model: 'small'
    });
    expect(first.device).toBe('CPU WASM');
    expect(first.hasTimestamps).toBe(true);
    expect(first.segments).toEqual([{ from: 0, to: 1.5, content: '你好 世界' }]);
    expect(calls).toEqual([
      { device: 'webgpu', dtype: smallSpec.webgpuDtype },
      { device: 'wasm', dtype: smallSpec.wasmDtype }
    ]);
    const dispose = (pipe as unknown as { dispose: ReturnType<typeof vi.fn> }).dispose;

    const second = await transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1, 2, 3]),
      model: 'small'
    });
    expect(second.device).toBe('CPU WASM');
    expect(calls.length).toBe(2);
    expect(pipe).toHaveBeenCalledTimes(2);
    expect(dispose).not.toHaveBeenCalled();
  });

  it('downloadBrowserWhisperModel 回退记入记忆，下一次下载/校验直接走 wasm', async () => {
    const pipe = makePipe();
    pipelineMock.mockImplementation(async (_task: string, _repo: string, opts: Record<string, unknown>) => {
      if (opts.device === 'webgpu') throw new Error('WebGPU unavailable');
      return pipe;
    });
    const first = await downloadBrowserWhisperModel('small', 'mirror');
    expect(first).toEqual({ device: 'wasm', dtype: smallSpec.wasmDtype });
    expect(pipelineMock).toHaveBeenCalledTimes(2);

    const second = await downloadBrowserWhisperModel('small', 'mirror');
    expect(second.device).toBe('wasm');
    expect(pipelineMock).toHaveBeenCalledTimes(3);
    expect(String(pipelineMock.mock.calls[2][2].device)).toBe('wasm');
  });
});

describe('本地 Whisper 请求级取消', () => {
  it('已取消的信号不入队、不解码、不阻塞后续转写', async () => {
    const pipe = makePipe();
    pipelineMock.mockImplementation(async (_task: string, _repo: string, opts: Record<string, unknown>) => {
      if (opts.device === 'webgpu') throw new Error('WebGPU init failed');
      return pipe;
    });
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      transcribeAudioWithBrowserWhisper({
        audioBytes: new Uint8Array([1]),
        model: 'small',
        signal: ctrl.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(decodeCount).toBe(0);
    expect(pipelineMock).not.toHaveBeenCalled();

    const ok = await transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1]),
      model: 'small'
    });
    expect(ok.segments[0].content).toBe('你好 世界');
    expect(decodeCount).toBe(1);
  });

  it('生成过程中取消：interrupt stopping_criteria 并抛 AbortError', async () => {
    let capturedOpts: Record<string, unknown> | undefined;
    const pipe = makePipe(async (_audio, opts) => {
      capturedOpts = opts;
      await new Promise<void>((resolve) => {
        const iv = setInterval(() => {
          const stopper = opts.stopping_criteria as { interrupted?: boolean } | undefined;
          if (stopper?.interrupted) {
            clearInterval(iv);
            resolve();
          }
        }, 1);
      });
      return { chunks: [{ text: '不应返回', timestamp: [0, 1] }] };
    });
    pipelineMock.mockImplementation(async (_task: string, _repo: string, opts: Record<string, unknown>) => {
      if (opts.device === 'webgpu') throw new Error('WebGPU init failed');
      return pipe;
    });
    const ctrl = new AbortController();
    const promise = transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1]),
      model: 'small',
      signal: ctrl.signal
    });
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(capturedOpts?.stopping_criteria).toBeDefined());
    expect(stopperInstances.length).toBe(1);
    ctrl.abort();
    await assertion;
    expect(stopperInstances[0].interrupted).toBe(true);
  });

  it('排队期间取消：不执行解码/推理，不卡死队列，后续任务正常完成', async () => {
    let releaseFirst: (() => void) | null = null;
    const firstPipe = makePipe(async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return { chunks: [{ text: '第一段', timestamp: [0, 2] }] };
    });
    const secondPipe = makePipe(async () => ({ chunks: [{ text: '第二段', timestamp: [0, 1] }] }));
    let wasmPipeCalls = 0;
    pipelineMock.mockImplementation(async (_task: string, _repo: string, opts: Record<string, unknown>) => {
      if (opts.device === 'webgpu') throw new Error('WebGPU init failed');
      wasmPipeCalls++;
      return wasmPipeCalls === 1 ? firstPipe : secondPipe;
    });

    const p1 = transcribeAudioWithBrowserWhisper({ audioBytes: new Uint8Array([1]), model: 'small' });
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());

    const ctrl = new AbortController();
    const p2 = transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1]),
      model: 'small',
      signal: ctrl.signal
    });
    const assertion = expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    ctrl.abort();
    (releaseFirst as unknown as () => void)();

    const r1 = await p1;
    expect(r1.segments[0].content).toBe('第一段');
    await assertion;
    // 被取消的任务没有触发第二次解码
    expect(decodeCount).toBe(1);

    // 换一个模型规格触发新管道，验证队列未被取消任务卡死
    const r3 = await transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1]),
      model: 'tiny'
    });
    expect(r3.segments[0].content).toBe('第二段');
    expect(decodeCount).toBe(2);
  });

  it('无 chunks 时回退纯文本，不伪造时间轴', async () => {
    const pipe = makePipe(async () => ({ text: ' 仅纯文本 ', chunks: [] }));
    pipelineMock.mockImplementation(async (_task: string, _repo: string, opts: Record<string, unknown>) => {
      if (opts.device === 'webgpu') throw new Error('WebGPU init failed');
      return pipe;
    });
    const result = await transcribeAudioWithBrowserWhisper({
      audioBytes: new Uint8Array([1]),
      model: 'small'
    });
    expect(result.hasTimestamps).toBe(false);
    expect(result.segments).toEqual([{ from: 0, to: 0, content: '仅纯文本' }]);
  });
});
