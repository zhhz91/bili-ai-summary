import {
  base64ToUint8Array,
  detectVoiceSegments,
  encodeMonoWav16Bit,
  uint8ArrayToBase64
} from '../shared/vad';
import type { VadAudioSlice } from '../shared/types';

const TARGET_SAMPLE_RATE = 16000;

/**
 * 利用浏览器原生 Web Audio API 将音频重采样为 16kHz 单声道：
 * - rawPcm：原始清晰语音，用于裁剪编码 WAV 发送给 ASR 模型；
 * - speechBandPcm：经过 300Hz-3400Hz 人声带通滤波，用于抑制低频 BGM 鼓点、精准检出人声开口秒数。
 */
async function renderDual16kChannels(decoded: AudioBuffer): Promise<{
  rawPcm: Float32Array;
  speechBandPcm: Float32Array;
}> {
  const targetFrames = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));

  // 通道 1：原始清晰 16kHz 单声道
  const rawCtx = new OfflineAudioContext(1, targetFrames, TARGET_SAMPLE_RATE);
  const rawSrc = rawCtx.createBufferSource();
  rawSrc.buffer = decoded;
  rawSrc.connect(rawCtx.destination);
  rawSrc.start(0);
  const rawRendered = await rawCtx.startRendering();
  const rawPcm = rawRendered.getChannelData(0);

  // 通道 2：人声带通滤波（中心 1100Hz，抑制低频 BGM 与高频底噪）
  const vadCtx = new OfflineAudioContext(1, targetFrames, TARGET_SAMPLE_RATE);
  const vadSrc = vadCtx.createBufferSource();
  vadSrc.buffer = decoded;
  const bandpass = vadCtx.createBiquadFilter();
  bandpass.type = 'bandpass';
  bandpass.frequency.value = 1100;
  bandpass.Q.value = 0.75;
  vadSrc.connect(bandpass);
  bandpass.connect(vadCtx.destination);
  vadSrc.start(0);
  const vadRendered = await vadCtx.startRendering();
  const speechBandPcm = vadRendered.getChannelData(0);

  return { rawPcm, speechBandPcm };
}

/**
 * 在内容脚本中完成本地音频解码 + 人声 VAD 切片 + 16kHz WAV 编码，
 * 为硅基流动 SenseVoiceSmall 等无原生时间戳的免费 ASR 补齐真实精确时间轴。
 */
export async function sliceAudioForVadAsr(audioBase64: string): Promise<VadAudioSlice[]> {
  const bytes = base64ToUint8Array(audioBase64);
  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('当前浏览器环境不支持 Web Audio 解码。');
  }

  const audioCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(arrayBuffer);
  } finally {
    void audioCtx.close().catch(() => {});
  }

  const { rawPcm, speechBandPcm } = await renderDual16kChannels(decoded);
  const ranges = detectVoiceSegments(speechBandPcm, TARGET_SAMPLE_RATE, {
    maxSegmentSec: 15,
    minSegmentSec: 0.45,
    mergeGapSec: 0.7,
    padSec: 0.25,
    maxSegments: 32
  });

  const slices: VadAudioSlice[] = [];
  for (const range of ranges) {
    const startIdx = Math.max(0, Math.floor(range.startSec * TARGET_SAMPLE_RATE));
    const endIdx = Math.min(rawPcm.length, Math.ceil(range.endSec * TARGET_SAMPLE_RATE));
    if (endIdx - startIdx < TARGET_SAMPLE_RATE * 0.25) continue;

    const subPcm = rawPcm.subarray(startIdx, endIdx);
    const wavBytes = encodeMonoWav16Bit(subPcm, TARGET_SAMPLE_RATE);
    slices.push({
      startSec: range.startSec,
      endSec: range.endSec,
      wavBase64: uint8ArrayToBase64(wavBytes)
    });
  }

  return slices;
}
