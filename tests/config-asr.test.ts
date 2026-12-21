import { describe, expect, it } from 'vitest';
import { parseTranscriptionPayload, resolveTranscriptionsUrl } from '../src/background/asr';
import {
  getWhisperRemoteHost,
  pickRuntimeDeviceAndDtype,
  resolveWhisperSpec,
  summarizeCachedWhisperModels
} from '../src/shared/local-whisper';
import {
  ASR_PRESETS,
  ASR_RECOMMENDATIONS,
  LOCAL_WHISPER_MODELS,
  PROVIDER_PRESETS,
  buildSystemPrompt,
  createDefaultSettings
} from '../src/shared/presets';
import {
  isAsrConfigured,
  normalizeSettings,
  parseImportedBackup,
  parseImportedSettings,
  serializeSettingsForExport
} from '../src/shared/storage';

describe('ASR 端点规范化、时间戳解析与配置导入导出', () => {
  it('正确规范化各类 ASR Base URL 为 /audio/transcriptions', () => {
    expect(resolveTranscriptionsUrl('https://api.siliconflow.cn/v1')).toBe(
      'https://api.siliconflow.cn/v1/audio/transcriptions'
    );
    expect(resolveTranscriptionsUrl('http://localhost:8000/v1/')).toBe(
      'http://localhost:8000/v1/audio/transcriptions'
    );
    expect(resolveTranscriptionsUrl('https://api.openai.com')).toBe(
      'https://api.openai.com/v1/audio/transcriptions'
    );
    expect(resolveTranscriptionsUrl('https://my-asr.local/v1/audio/transcriptions')).toBe(
      'https://my-asr.local/v1/audio/transcriptions'
    );
  });

  it('ASR 返回真实 segments/chunks 时保留精确时间戳，仅返回纯文本时不伪造假时间轴', () => {
    const withSegs = parseTranscriptionPayload({
      segments: [
        { start: 20.1, end: 24.5, text: 'ありがとう' },
        { start: 25.0, end: 29.2, text: '私を諦めないでいてくれてありがとう' }
      ]
    });
    expect(withSegs.hasTimestamps).toBe(true);
    expect(withSegs.segments[0].from).toBe(20.1);

    const withChunks = parseTranscriptionPayload({
      chunks: [{ timestamp: [19.8, 23.4], text: 'ありがとう' }]
    });
    expect(withChunks.hasTimestamps).toBe(true);
    expect(withChunks.segments[0].from).toBe(19.8);

    const plainOnly = parseTranscriptionPayload({
      text: 'ありがとう。私を諦めないでいてくれてありがとう。'
    });
    expect(plainOnly.hasTimestamps).toBe(false);
    expect(plainOnly.segments).toHaveLength(2);
    expect(plainOnly.segments[1].from).toBe(0);

    const promptNoTs = buildSystemPrompt('standard', 'asr', '', { hasTimestamps: false });
    expect(promptNoTs).toContain('严禁自行猜测或编造任何 [MM:SS] 时间戳');
  });

  it('配置导出支持默认脱敏 API Key 与完整保留，并能正确导入恢复', () => {
    const settings = createDefaultSettings();
    settings.profiles[0].apiKey = 'sk-secret-main';
    settings.asr.enabled = true;
    settings.asr.apiKey = 'sk-secret-asr';
    settings.detectSponsorSegments = true;

    const redactedJson = serializeSettingsForExport(settings, false);
    const parsedRedacted = parseImportedSettings(redactedJson);
    expect(parsedRedacted.profiles[0].apiKey).toBe('');
    expect(parsedRedacted.asr.apiKey).toBe('');
    expect(parsedRedacted.detectSponsorSegments).toBe(true);

    const fullJson = serializeSettingsForExport(settings, true);
    const parsedFull = parseImportedSettings(fullJson);
    expect(parsedFull.profiles[0].apiKey).toBe('sk-secret-main');
    expect(parsedFull.asr.apiKey).toBe('sk-secret-asr');
  });

  it('全量备份导出与解析同时包含历史总结与跨视频知识库收藏，并兼容旧版仅配置 JSON', () => {
    const settings = createDefaultSettings();
    const history = [
      {
        key: 'BV1xx411c7mD#p1::standard',
        videoKey: 'BV1xx411c7mD#p1',
        bvid: 'BV1xx411c7mD',
        page: 1,
        title: '测试视频',
        partTitle: '',
        ownerName: '测试UP',
        duration: 120,
        url: 'https://www.bilibili.com/video/BV1xx411c7mD/',
        mode: 'standard' as const,
        modelLabel: 'DeepSeek · deepseek-chat',
        source: 'subtitle' as const,
        markdown: '## 核心摘要\n测试内容',
        durationMs: 1200,
        updatedAt: 1700000000000
      }
    ];
    const bookmarks = [
      {
        id: 'bm-1',
        videoKey: 'BV1xx411c7mD#p2',
        bvid: 'BV1xx411c7mD',
        page: 2,
        title: '测试视频',
        ownerName: '测试UP',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2',
        seconds: 42,
        timeLabel: '00:42',
        text: '关键知识点',
        note: '复习重点',
        createdAt: 1700000001000
      }
    ];

    const bundleJson = serializeSettingsForExport(settings, false, { history, bookmarks });
    const parsed = parseImportedBackup(bundleJson);
    expect(parsed.history).toHaveLength(1);
    expect(parsed.history[0].key).toBe('BV1xx411c7mD#p1::standard');
    expect(parsed.bookmarks).toHaveLength(1);
    expect(parsed.bookmarks[0].note).toBe('复习重点');

    // 旧版仅配置 JSON 也能正常解析，history/bookmarks 为空数组
    const legacyJson = serializeSettingsForExport(settings, false);
    const parsedLegacy = parseImportedBackup(legacyJson);
    expect(parsedLegacy.history).toEqual([]);
    expect(parsedLegacy.bookmarks).toEqual([]);
  });

  it('旧版外部脚本本地 Whisper 配置可平滑迁移为浏览器内置离线 Whisper 模型', () => {
    const migratedSmall = normalizeSettings({
      asr: {
        enabled: true,
        presetId: 'local',
        baseUrl: 'http://127.0.0.1:8001/v1',
        apiKey: 'local-no-key',
        model: 'Systran/faster-whisper-small',
        language: 'zh'
      }
    });
    expect(migratedSmall.asr.baseUrl).toBe('browser://local-whisper');
    expect(migratedSmall.asr.apiKey).toBe('');
    expect(migratedSmall.asr.model).toBe('onnx-community/whisper-small');

    const migratedTurbo = normalizeSettings({
      asr: {
        enabled: true,
        presetId: 'local',
        baseUrl: 'http://127.0.0.1:8001/v1',
        apiKey: '',
        model: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
        language: 'ja'
      }
    });
    expect(migratedTurbo.asr.model).toBe('onnx-community/whisper-large-v3-turbo');

    const migratedMedium = normalizeSettings({
      asr: {
        enabled: true,
        presetId: 'local',
        baseUrl: 'http://127.0.0.1:8001/v1',
        model: 'Systran/faster-whisper-medium'
      }
    });
    expect(migratedMedium.asr.model).toBe('Xenova/whisper-medium');
  });

  it('默认文字总结配置为空白自定义模式，不强塞慢速预设', () => {
    const defaults = createDefaultSettings();
    expect(defaults.profiles).toHaveLength(1);
    expect(defaults.profiles[0].providerId).toBe('custom');
    expect(defaults.profiles[0].baseUrl).toBe('');
    expect(defaults.profiles[0].apiKey).toBe('');
    expect(defaults.profiles[0].model).toBe('');
  });

  it('浏览器内置离线 Whisper 缓存检测、模型匹配与 WebGPU/WASM 自动精度策略准确无误', () => {
    expect(getWhisperRemoteHost('mirror')).toBe('https://hf-mirror.com');
    expect(getWhisperRemoteHost('official')).toBe('https://huggingface.co');

    // 兼容旧配置名称与新 ONNX 仓库名
    expect(resolveWhisperSpec('onnx-community/whisper-small').id).toBe('small');
    expect(resolveWhisperSpec('Systran/faster-whisper-small').id).toBe('small');
    expect(resolveWhisperSpec('onnx-community/whisper-large-v3-turbo').id).toBe('large-v3-turbo');
    expect(resolveWhisperSpec('whisper-1').id).toBe('small');

    // 模拟浏览器 Cache API 条目（必须同时具备 encoder 与 decoder 才判为已完整缓存）
    const states = summarizeCachedWhisperModels([
      {
        url: 'https://hf-mirror.com/onnx-community/whisper-small/resolve/main/onnx/encoder_model_q4.onnx',
        contentLength: 66_000_000
      },
      {
        url: 'https://hf-mirror.com/onnx-community/whisper-small/resolve/main/onnx/decoder_model_merged_q4.onnx',
        contentLength: 232_000_000
      },
      {
        url: 'https://hf-mirror.com/onnx-community/whisper-tiny/resolve/main/onnx/encoder_model_fp16.onnx',
        contentLength: 16_000_000
      }
    ]);
    expect(states).toHaveLength(5);
    const smallState = states.find((s) => s.specId === 'small');
    expect(smallState?.installed).toBe(true);
    expect(smallState?.cachedBytes).toBe(298_000_000);
    expect(smallState?.cachedDtypeHint).toBe('q4');
    expect(smallState?.cachedHost).toBe('https://hf-mirror.com');
    // tiny 只有 encoder 没有 decoder，不应误判为已安装
    expect(states.find((s) => s.specId === 'tiny')?.installed).toBe(false);

    // WebGPU / WASM 自动选型
    const tinySpec = resolveWhisperSpec('tiny');
    const turboSpec = resolveWhisperSpec('large-v3-turbo');
    expect(
      pickRuntimeDeviceAndDtype(tinySpec, {
        webgpuAvailable: true,
        shaderF16Available: true,
        deviceLabel: 'WebGPU'
      })
    ).toEqual({ device: 'webgpu', dtype: 'fp16' });
    expect(
      pickRuntimeDeviceAndDtype(tinySpec, {
        webgpuAvailable: true,
        shaderF16Available: false,
        deviceLabel: 'WebGPU'
      })
    ).toEqual({ device: 'webgpu', dtype: 'q4' });
    expect(
      pickRuntimeDeviceAndDtype(turboSpec, {
        webgpuAvailable: false,
        shaderF16Available: false,
        deviceLabel: 'CPU'
      })
    ).toEqual({ device: 'wasm', dtype: 'q8' });

    // 内置离线模式无需 Base URL 和 API Key 即可判定为已配置
    expect(
      isAsrConfigured({
        enabled: true,
        presetId: 'local',
        baseUrl: '',
        apiKey: '',
        model: 'onnx-community/whisper-small',
        language: 'zh',
        enableVadTimestamps: true,
        whisperMirror: 'mirror'
      })
    ).toBe(true);
  });

  it('所有推荐语音模型与本地 Whisper 规格均完整标注优势、缺点与适用场景且不含 Groq', () => {
    expect(ASR_RECOMMENDATIONS.length).toBeGreaterThanOrEqual(4);
    for (const rec of ASR_RECOMMENDATIONS) {
      expect(rec.pros.length).toBeGreaterThan(0);
      expect(rec.cons.length).toBeGreaterThan(0);
      expect(rec.bestFor.length).toBeGreaterThan(0);
      expect(`${rec.title} ${rec.model} ${rec.vendor}`.toLowerCase()).not.toContain('groq');
    }

    expect(LOCAL_WHISPER_MODELS.map((m) => m.id)).toEqual([
      'tiny',
      'base',
      'small',
      'medium',
      'large-v3-turbo'
    ]);
    for (const spec of LOCAL_WHISPER_MODELS) {
      expect(spec.pros.length).toBeGreaterThan(0);
      expect(spec.cons.length).toBeGreaterThan(0);
      expect(spec.params).toBeTruthy();
      expect(spec.diskSize).toBeTruthy();
      expect(spec.vramNeed).toBeTruthy();
    }

    // 所有文字与语音服务商下拉选项均明确标注费用与速度
    for (const p of PROVIDER_PRESETS) {
      expect(p.label).toMatch(/免费|付费|费用/);
      expect(p.label).toMatch(/速度|快|慢/);
    }
    for (const p of ASR_PRESETS) {
      expect(p.label).toMatch(/免费|付费|费用/);
      expect(p.label).toMatch(/速度|快|慢/);
    }
  });

  it('DeepSeek 预设包含官方多模态模型 deepseek-flash 并清晰区分纯文本模型', () => {
    const deepseek = PROVIDER_PRESETS.find((p) => p.id === 'deepseek');
    expect(deepseek).toBeTruthy();
    expect(deepseek!.suggestedModels).toContain('deepseek-flash');
    expect(deepseek!.suggestedModels).toContain('deepseek-chat');
    expect(deepseek!.suggestedModels).toContain('deepseek-reasoner');
    expect(deepseek!.suggestedModels).toContain('deepseek-v4-pro');
    expect(deepseek!.suggestedModelHints?.['deepseek-flash']).toMatch(/多模态|识图/);
    expect(deepseek!.suggestedModelHints?.['deepseek-chat']).toMatch(/纯文本/);
    expect(deepseek!.suggestedModelHints?.['deepseek-reasoner']).toMatch(/纯文本/);
    expect(deepseek!.suggestedModelHints?.['deepseek-v4-pro']).toMatch(/纯文本/);
  });
});
