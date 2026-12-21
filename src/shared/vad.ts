export interface VoiceTimeRange {
  startSec: number;
  endSec: number;
}

export interface VadOptions {
  /** 最大单段切片时长（秒），超过会在局部能量低谷处自动细分 */
  maxSegmentSec?: number;
  /** 最小有效人声时长（秒），短于该值视为瞬时杂音丢弃 */
  minSegmentSec?: number;
  /** 相邻语音段间隔小于该值时合并为同一句 */
  mergeGapSec?: number;
  /** 每段首尾额外保留的防吞字缓冲（秒） */
  padSec?: number;
  /** 最多切片数量（长视频自动放大窗口防触及免费 API 频率限制） */
  maxSegments?: number;
}

/**
 * 基于短时 RMS 能量分布与局部低谷切分的自适应人声活动检测（VAD）。
 * 适用于带背景音乐（BGM）或连续口播的视频音频，输出精确的真实起止秒数列表。
 */
export function detectVoiceSegments(
  detectionPcm: Float32Array,
  sampleRate: number,
  options: VadOptions = {}
): VoiceTimeRange[] {
  if (detectionPcm.length === 0 || sampleRate <= 0) return [];

  const totalSec = detectionPcm.length / sampleRate;
  const maxSegments = options.maxSegments ?? 36;
  // 若视频很长，自适应放宽单段上限确保总切片数可控，避免触发免费 API 频控
  const autoMaxSeg = Math.max(options.maxSegmentSec ?? 16, Math.ceil(totalSec / maxSegments));
  const minSegmentSec = options.minSegmentSec ?? 0.45;
  const mergeGapSec = options.mergeGapSec ?? 0.7;
  const padSec = options.padSec ?? 0.25;

  const frameSec = 0.05; // 50ms 帧精度
  const frameSize = Math.max(1, Math.floor(sampleRate * frameSec));
  const frameCount = Math.floor(detectionPcm.length / frameSize);
  if (frameCount === 0) {
    return [{ startSec: 0, endSec: Number(totalSec.toFixed(2)) }];
  }

  // 1. 计算每帧 RMS 能量
  const rawRms = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSize;
    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const v = detectionPcm[start + i];
      sumSq += v * v;
    }
    rawRms[f] = Math.sqrt(sumSq / frameSize);
  }

  // 2. 3 帧滑动平滑抑制偶发毛刺
  const smoothRms = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const prev = f > 0 ? rawRms[f - 1] : rawRms[f];
    const next = f + 1 < frameCount ? rawRms[f + 1] : rawRms[f];
    smoothRms[f] = (prev + rawRms[f] * 2 + next) * 0.25;
  }

  // 3. 按能量分布自适应设定底噪与触发门限
  const sorted = Array.from(smoothRms).sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.25)] ?? 0;
  const peakRef = sorted[Math.floor(sorted.length * 0.92)] ?? 0;
  const dynamicRange = Math.max(0, peakRef - noiseFloor);

  const threshold = Math.max(
    0.008,
    noiseFloor * 1.85,
    noiseFloor + dynamicRange * 0.26
  );

  // 4. 提取超过门限的连续语音区间
  const rawRanges: VoiceTimeRange[] = [];
  let activeStartFrame = -1;

  for (let f = 0; f < frameCount; f++) {
    if (smoothRms[f] >= threshold) {
      if (activeStartFrame === -1) activeStartFrame = f;
    } else if (activeStartFrame !== -1) {
      rawRanges.push({
        startSec: activeStartFrame * frameSec,
        endSec: f * frameSec
      });
      activeStartFrame = -1;
    }
  }
  if (activeStartFrame !== -1) {
    rawRanges.push({
      startSec: activeStartFrame * frameSec,
      endSec: totalSec
    });
  }

  // 5. 合并短停顿间隙，过滤瞬时杂音并加首尾防吞字缓冲
  const merged: VoiceTimeRange[] = [];
  for (const r of rawRanges) {
    const prev = merged[merged.length - 1];
    if (prev && r.startSec - prev.endSec <= mergeGapSec) {
      prev.endSec = r.endSec;
    } else {
      merged.push({ ...r });
    }
  }

  let filtered = merged
    .filter((r) => r.endSec - r.startSec >= minSegmentSec)
    .map((r) => ({
      startSec: Math.max(0, r.startSec - padSec),
      endSec: Math.min(totalSec, r.endSec + padSec)
    }));

  // 合并因加缓冲产生重叠的相邻段
  const coalesced: VoiceTimeRange[] = [];
  for (const r of filtered) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && r.startSec <= prev.endSec + 0.05) {
      prev.endSec = Math.max(prev.endSec, r.endSec);
    } else {
      coalesced.push(r);
    }
  }
  filtered = coalesced;

  // 若极端低音量/纯平能量未检出任何段，兜底将整段音频纳入并在低谷切分
  if (filtered.length === 0) {
    filtered = [{ startSec: 0, endSec: totalSec }];
  }

  // 6. 将超过 autoMaxSeg 的连续长口播在局部能量最低谷处自然切分
  const splitLongSegment = (seg: VoiceTimeRange): VoiceTimeRange[] => {
    const out: VoiceTimeRange[] = [];
    let cursor = seg.startSec;

    while (seg.endSec - cursor > autoMaxSeg + 1.5) {
      const minSplitSec = cursor + Math.max(4, autoMaxSeg * 0.45);
      const maxSplitSec = Math.min(seg.endSec - 2, cursor + autoMaxSeg);
      const startIdx = Math.max(0, Math.floor(minSplitSec / frameSec));
      const endIdx = Math.min(frameCount - 1, Math.floor(maxSplitSec / frameSec));

      let bestIdx = endIdx;
      let bestVal = Infinity;
      for (let idx = startIdx; idx <= endIdx; idx++) {
        if (smoothRms[idx] < bestVal) {
          bestVal = smoothRms[idx];
          bestIdx = idx;
        }
      }

      const splitAt = Math.min(seg.endSec, Math.max(cursor + 2, bestIdx * frameSec));
      out.push({ startSec: cursor, endSec: splitAt });
      cursor = splitAt;
    }

    if (seg.endSec - cursor >= 0.3) {
      out.push({ startSec: cursor, endSec: seg.endSec });
    }
    return out;
  };

  const finalSegments: VoiceTimeRange[] = [];
  for (const seg of filtered) {
    finalSegments.push(...splitLongSegment(seg));
  }

  return finalSegments
    .slice(0, maxSegments)
    .map((s) => ({
      startSec: Number(s.startSec.toFixed(2)),
      endSec: Number(s.endSec.toFixed(2))
    }));
}

/**
 * 将单声道 Float32Array PCM 编码为标准 16-bit PCM WAV 字节流（零依赖，仅 44 字节头）。
 */
export function encodeMonoWav16Bit(samples: Float32Array, sampleRate: number): Uint8Array {
  const numSamples = samples.length;
  const dataByteLength = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(''));
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
