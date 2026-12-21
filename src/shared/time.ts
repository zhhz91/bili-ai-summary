/**
 * 秒数格式化为 MM:SS 或 H:MM:SS。
 */
export function formatSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * 将 "MM:SS" 或 "H:MM:SS"（兼容中文全角冒号）解析为总秒数；非法返回 null。
 */
export function parseTimestampToSeconds(raw: string): number | null {
  const normalized = raw.trim().replace(/：/g, ':');
  const parts = normalized.split(':');
  if (parts.length !== 2 && parts.length !== 3) {
    return null;
  }

  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n))) {
    return null;
  }

  if (nums.length === 2) {
    const [m, s] = nums;
    if (s >= 60) return null;
    return m * 60 + s;
  }

  const [h, m, s] = nums;
  if (m >= 60 || s >= 60) return null;
  return h * 3600 + m * 60 + s;
}
