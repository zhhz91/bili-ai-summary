import { describe, expect, it } from 'vitest';
import { cleanAsrText, isTimestampLessAsrModel } from '../src/background/asr';
import {
  base64ToUint8Array,
  detectVoiceSegments,
  encodeMonoWav16Bit,
  uint8ArrayToBase64
} from '../src/shared/vad';

describe('本地人声 VAD 静音切片与 WAV 编码', () => {
  it('能跳过前 20 秒柔和底噪/BGM，精准定位 20s 处开口的真实语音区间', () => {
    const sampleRate = 16000;
    const totalSec = 55;
    const pcm = new Float32Array(sampleRate * totalSec);

    // 模拟 0~55s 柔和背景音（幅值 ~0.015）
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.015;
    }

    // 模拟 20.0s ~ 27.5s 人声独白（幅值 ~0.35）
    const speechStart = 20 * sampleRate;
    const speechEnd = Math.floor(27.5 * sampleRate);
    for (let i = speechStart; i < speechEnd; i++) {
      pcm[i] += Math.sin((2 * Math.PI * 950 * i) / sampleRate) * 0.35;
    }

    const segments = detectVoiceSegments(pcm, sampleRate);
    expect(segments).toHaveLength(1);
    // 起始时间应紧贴 20s（带 0.25s 防吞字前缓冲，约 19.75s）
    expect(segments[0].startSec).toBeGreaterThanOrEqual(19.5);
    expect(segments[0].startSec).toBeLessThanOrEqual(20.2);
    expect(segments[0].endSec).toBeGreaterThanOrEqual(27.3);
    expect(segments[0].endSec).toBeLessThanOrEqual(28.0);
  });

  it('超长连续口播自动在能量低谷处分段，不超过单段上限', () => {
    const sampleRate = 16000;
    const totalSec = 36;
    const pcm = new Float32Array(sampleRate * totalSec);

    for (let i = 0; i < pcm.length; i++) {
      const sec = i / sampleRate;
      // 每 10 秒制造一个 0.3 秒的换气低谷
      const inPause = Math.abs((sec % 10) - 0) < 0.15 && sec > 1;
      const amp = inPause ? 0.02 : 0.3;
      pcm[i] = Math.sin((2 * Math.PI * 800 * i) / sampleRate) * amp;
    }

    const segments = detectVoiceSegments(pcm, sampleRate, { maxSegmentSec: 12 });
    expect(segments.length).toBeGreaterThanOrEqual(3);
    for (const seg of segments) {
      expect(seg.endSec - seg.startSec).toBeLessThanOrEqual(13.6);
    }
  });

  it('编码合法的 16kHz 单声道 16-bit WAV 字节流并支持 Base64 无损往返', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wav = encodeMonoWav16Bit(samples, 16000);
    expect(wav.byteLength).toBe(44 + samples.length * 2);
    expect(String.fromCharCode(wav[0], wav[1], wav[2], wav[3])).toBe('RIFF');
    expect(String.fromCharCode(wav[8], wav[9], wav[10], wav[11])).toBe('WAVE');

    const b64 = uint8ArrayToBase64(wav);
    const decoded = base64ToUint8Array(b64);
    expect(decoded.byteLength).toBe(wav.byteLength);
    expect(decoded[0]).toBe(wav[0]);
    expect(decoded[44]).toBe(wav[44]);
  });

  it('准确识别无原生时间戳模型并清洗 SenseVoice 控制标签', () => {
    expect(isTimestampLessAsrModel('FunAudioLLM/SenseVoiceSmall')).toBe(true);
    expect(isTimestampLessAsrModel('whisper-large-v3-turbo')).toBe(false);
    expect(cleanAsrText('<|ja|><|NEUTRAL|><|Speech|>ありがとう<|BGM|>')).toBe('ありがとう');
    expect(cleanAsrText('<|nospeech|><|BGM|>')).toBe('');
  });
});
