import type { ScreenshotNote } from '../shared/types';

/**
 * 视频截图体积大（JPEG dataURL），放 chrome.storage.local 会拖慢设置读写。
 * 这里用源站（www.bilibili.com）的 IndexedDB 持久保存，并按总容量 LRU 淘汰。
 */
export const SCREENSHOTS_DB_NAME = 'bili-ai-summary-screenshots';
export const SCREENSHOTS_STORE_NAME = 'video-screenshots';
export const MAX_SHOTS_PER_VIDEO = 24;
export const MAX_SCREENSHOT_BYTES = 80 * 1024 * 1024;

interface ScreenshotRecord {
  videoKey: string;
  shots: ScreenshotNote[];
  updatedAt: number;
  bytes: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;
/**
 * 每个标签页模块实例只记住“本页最后一次确认到的列表”。
 * 旧式整组 saveScreenshots 相对它做增量 diff；其他标签页新增、且不在本页基线里的截图不会被误删。
 */
const knownLocalSnapshots = new Map<string, ScreenshotNote[]>();

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB，无法保存截图。'));
      return;
    }
    const req = indexedDB.open(SCREENSHOTS_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SCREENSHOTS_STORE_NAME)) {
        db.createObjectStore(SCREENSHOTS_STORE_NAME, { keyPath: 'videoKey' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('打开截图数据库失败。'));
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('截图数据库被其他标签页占用，请关闭旧页面后重试。'));
    };
  });
  return dbPromise;
}

export function estimateShotsBytes(shots: ScreenshotNote[]): number {
  let bytes = 0;
  for (const shot of shots) {
    bytes += (shot.dataUrl?.length ?? 0) + (shot.originalDataUrl?.length ?? 0) + (shot.caption?.length ?? 0);
  }
  // UTF-16 字符串占 2 字节；相比实际 dataURL 体积保守估算亦足够用于容量控制。
  return Math.ceil(bytes * 1.5);
}

function normalizeShots(raw: unknown): ScreenshotNote[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (shot): shot is ScreenshotNote =>
      Boolean(
        shot &&
          typeof shot === 'object' &&
          typeof shot.id === 'string' &&
          shot.id.length > 0 &&
          typeof shot.dataUrl === 'string'
      )
  );
}

/**
 * 已落盘记录必须结构完整；损坏的记录不能被当作“首次不存在/空列表”吞掉，
 * 否则下一次保存会静默丢失用户原有截图。
 */
function parseStoredShots(raw: unknown): ScreenshotNote[] {
  if (!Array.isArray(raw)) throw new Error('本地截图数据已损坏，无法读取。');
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('本地截图数据已损坏，无法读取。');
    }
    const shot = item as Record<string, unknown>;
    if (
      typeof shot.id !== 'string' ||
      !shot.id ||
      typeof shot.dataUrl !== 'string' ||
      typeof shot.label !== 'string' ||
      typeof shot.seconds !== 'number' ||
      !Number.isFinite(shot.seconds) ||
      (shot.originalDataUrl !== undefined && typeof shot.originalDataUrl !== 'string') ||
      (shot.caption !== undefined && typeof shot.caption !== 'string')
    ) {
      throw new Error('本地截图数据已损坏，无法读取。');
    }
    return { ...(shot as unknown as ScreenshotNote) };
  });
}

function cloneShots(shots: ScreenshotNote[]): ScreenshotNote[] {
  return shots.map((shot) => ({ ...shot }));
}

function shotsEqual(a: ScreenshotNote, b: ScreenshotNote): boolean {
  return (
    a.id === b.id &&
    a.seconds === b.seconds &&
    a.label === b.label &&
    a.dataUrl === b.dataUrl &&
    (a.originalDataUrl ?? '') === (b.originalDataUrl ?? '') &&
    (a.caption ?? '') === (b.caption ?? '')
  );
}

function isQuotaError(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014)
  ) || (err instanceof Error && err.name === 'QuotaExceededError');
}

export async function loadScreenshots(videoKey: string): Promise<ScreenshotNote[]> {
  if (!videoKey) return [];
  let shots: ScreenshotNote[];
  try {
    const db = await openDb();
    shots = await new Promise<ScreenshotNote[]>((resolve, reject) => {
      let record: ScreenshotRecord | undefined;
      let gotRecord = false;
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const tx = db.transaction(SCREENSHOTS_STORE_NAME, 'readonly');
      const req = tx.objectStore(SCREENSHOTS_STORE_NAME).get(videoKey);
      req.onsuccess = () => {
        record = req.result as ScreenshotRecord | undefined;
        gotRecord = true;
      };
      req.onerror = () => fail(req.error ?? new Error('读取截图失败。'));
      tx.oncomplete = () => {
        if (settled) return;
        if (!gotRecord) {
          fail(new Error('读取截图事务未返回结果。'));
          return;
        }
        let shotsFromRecord: ScreenshotNote[];
        try {
          // 只有事务成功完成且确实没有该 videoKey 的记录时才视为“首次不存在”。
          if (record === undefined) {
            shotsFromRecord = [];
          } else if (!record || typeof record !== 'object' || Array.isArray(record)) {
            fail(new Error('本地截图数据已损坏，无法读取。'));
            return;
          } else {
            shotsFromRecord = parseStoredShots(record.shots);
          }
        } catch (err) {
          fail(err);
          return;
        }
        settled = true;
        resolve(shotsFromRecord);
      };
      tx.onerror = () => fail(tx.error ?? req.error ?? new Error('读取截图事务失败。'));
      tx.onabort = () => fail(tx.error ?? new Error('读取截图事务被中止。'));
    });
  } catch (err) {
    // 读取/打开/事务失败必须 reject；调用方不会把失败标成已加载，也不会拿空列表覆盖已有截图。
    throw err instanceof Error ? err : new Error(String(err));
  }
  knownLocalSnapshots.set(videoKey, cloneShots(shots));
  return shots;
}

export interface SaveScreenshotsResult {
  shots: ScreenshotNote[];
  /** 当前视频因单视频数量上限或图片体积上限而清理的旧图数量。 */
  trimmed: number;
  bytes: number;
  /** 因全局容量被 LRU 清理掉的其他视频键（不再静默，调用方应提示）。 */
  evictedVideoKeys: string[];
  /** 当前视频被数量/体积上限清理的具体 shot id。 */
  droppedShotIds: string[];
  added: number;
  updated: number;
  deleted: number;
}

export interface SaveScreenshotsOptions {
  /** 调用方上次看到的该视频快照；提供时仅把相对这份基线的差异合并进事务内最新记录。 */
  base?: ScreenshotNote[];
  /** replace 为旧式整组替换；merge 按 id 增量合并。默认有基线时 merge，无基线时 replace。 */
  mode?: 'merge' | 'replace';
}

export interface ScreenshotPatch {
  caption?: string;
  dataUrl?: string;
  originalDataUrl?: string;
}

interface MutationOutput {
  next: ScreenshotNote[];
  meta?: { added?: number; updated?: number; deleted?: number };
}

async function commitScreenshotChange(
  videoKey: string,
  transform: (current: ScreenshotNote[]) => MutationOutput
): Promise<SaveScreenshotsResult> {
  if (!videoKey) throw new Error('缺少视频标识，无法保存截图。');
  const db = await openDb();
  let result: SaveScreenshotsResult;
  try {
    result = await new Promise<SaveScreenshotsResult>((resolve, reject) => {
      const tx = db.transaction(SCREENSHOTS_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SCREENSHOTS_STORE_NAME);
      const currentReq = store.get(videoKey);
      const allReq = store.getAll();
      let currentRecord: ScreenshotRecord | undefined;
      let allRecords: ScreenshotRecord[] = [];
      let gotCurrent = false;
      let gotAll = false;
      let finished = false;
      let finalResult: SaveScreenshotsResult | null = null;

      const fail = (err: unknown) => {
        if (finished) return;
        finished = true;
        reject(err instanceof Error ? err : new Error(String(err)));
        try {
          tx.abort();
        } catch {
          // 事务可能已经因 request error 进入 aborting，由 onabort 收尾。
        }
      };

      const apply = () => {
        if (finished || !gotCurrent || !gotAll) return;
        try {
          if (
            currentRecord !== undefined &&
            (!currentRecord || typeof currentRecord !== 'object' || Array.isArray(currentRecord))
          ) {
            throw new Error('本地截图数据已损坏，无法更新记录。');
          }
          // 写入同样严格校验现有记录，绝不把损坏记录当作空列表后覆盖掉。
          const current = currentRecord ? parseStoredShots(currentRecord.shots) : [];
          const transformed = transform(current);
          let working = normalizeShots(transformed.next);
          const droppedShotIds: string[] = [];
          const overLimit = working.length - MAX_SHOTS_PER_VIDEO;
          if (overLimit > 0) {
            droppedShotIds.push(...working.slice(0, overLimit).map((shot) => shot.id));
            working = working.slice(-MAX_SHOTS_PER_VIDEO);
          }
          while (working.length > 1 && estimateShotsBytes(working) > MAX_SCREENSHOT_BYTES) {
            droppedShotIds.push(working[0].id);
            working = working.slice(1);
          }
          const bytes = estimateShotsBytes(working);
          if (bytes > MAX_SCREENSHOT_BYTES) {
            throw new Error('截图超过 80MB 本地存储上限，请降低图片尺寸或删除旧截图后重试。');
          }
          const evictedVideoKeys: string[] = [];
          if (working.length === 0) {
            store.delete(videoKey);
          } else {
            const others = allRecords
              .filter((item) => item.videoKey !== videoKey)
              .map((item) => ({
                videoKey: item.videoKey,
                bytes: item.bytes || estimateShotsBytes(normalizeShots(item.shots)),
                updatedAt: item.updatedAt || 0
              }))
              .sort((a, b) => a.updatedAt - b.updatedAt);
            let total = bytes + others.reduce((sum, item) => sum + item.bytes, 0);
            for (const candidate of others) {
              if (total <= MAX_SCREENSHOT_BYTES) break;
              store.delete(candidate.videoKey);
              evictedVideoKeys.push(candidate.videoKey);
              total -= candidate.bytes;
            }
            store.put({
              videoKey,
              shots: working,
              updatedAt: Date.now(),
              bytes
            } satisfies ScreenshotRecord);
          }
          finalResult = {
            shots: working,
            trimmed: droppedShotIds.length,
            bytes: working.length === 0 ? 0 : bytes,
            evictedVideoKeys,
            droppedShotIds,
            added: transformed.meta?.added ?? 0,
            updated: transformed.meta?.updated ?? 0,
            deleted: transformed.meta?.deleted ?? 0
          };
        } catch (err) {
          fail(err);
        }
      };

      currentReq.onsuccess = () => {
        currentRecord = currentReq.result as ScreenshotRecord | undefined;
        gotCurrent = true;
        apply();
      };
      currentReq.onerror = () => fail(currentReq.error ?? new Error('读取当前截图失败。'));
      allReq.onsuccess = () => {
        allRecords = allReq.result as ScreenshotRecord[];
        gotAll = true;
        apply();
      };
      allReq.onerror = () => fail(allReq.error ?? new Error('读取截图占用失败。'));
      tx.oncomplete = () => {
        if (finished) return;
        if (!finalResult) {
          fail(new Error('保存截图事务未返回结果。'));
          return;
        }
        finished = true;
        resolve(finalResult);
      };
      tx.onerror = () => fail(tx.error ?? currentReq.error ?? allReq.error ?? new Error('保存截图失败。'));
      tx.onabort = () => fail(tx.error ?? new Error('保存截图事务被中止。'));
    });
  } catch (err) {
    if (isQuotaError(err)) {
      throw new Error('浏览器存储空间不足，截图未保存；请删除旧截图或清理浏览器存储空间后重试。');
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
  knownLocalSnapshots.set(videoKey, cloneShots(result.shots));
  return result;
}

/**
 * 保存某个视频的截图（兼容旧调用）。同一标签页先 load 过时，传入列表相对本页基线按 shot id
 * 识别新增/修改/删除，并在同一个 readwrite 事务里合并数据库最新记录，避免整组覆盖其他标签页。
 * 无基线且未显式传 options.base 时保持旧式整组替换语义。新代码建议使用 add/update/delete 增量 API。
 * 保存失败会抛错，调用方据此保留旧状态并提示用户，而不是假装成功。
 */
export async function saveScreenshots(
  videoKey: string,
  shots: ScreenshotNote[],
  options: SaveScreenshotsOptions = {}
): Promise<SaveScreenshotsResult> {
  if (!videoKey) throw new Error('缺少视频标识，无法保存截图。');
  const incoming = normalizeShots(shots);
  const explicitBase = options.base !== undefined;
  const trackedBase = knownLocalSnapshots.get(videoKey);
  const useMerge =
    options.mode === 'merge' ||
    (options.mode !== 'replace' && (explicitBase || trackedBase !== undefined));
  if (!useMerge) {
    return commitScreenshotChange(videoKey, () => ({
      next: incoming,
      meta: { added: incoming.length, updated: 0, deleted: 0 }
    }));
  }
  const base = normalizeShots(explicitBase ? options.base : trackedBase ?? []);
  const baseById = new Map(base.map((shot) => [shot.id, shot]));
  const incomingById = new Map<string, ScreenshotNote>();
  for (const shot of incoming) incomingById.set(shot.id, shot);

  return commitScreenshotChange(videoKey, (current) => {
    let addedCount = 0;
    let updatedCount = 0;
    let deletedCount = 0;
    // 只删除本页基线中确实存在、且本页这次明确移除的 id；其他标签页新增的 id 不在基线里，安全保留。
    const deletedIds = new Set<string>();
    for (const id of baseById.keys()) {
      if (!incomingById.has(id)) deletedIds.add(id);
    }
    const working = current.filter((shot) => {
      if (!deletedIds.has(shot.id)) return true;
      deletedCount++;
      return false;
    });
    for (const shot of incomingById.values()) {
      const previous = baseById.get(shot.id);
      if (previous === undefined) {
        addedCount++;
        const existingIndex = working.findIndex((item) => item.id === shot.id);
        if (existingIndex >= 0) working[existingIndex] = { ...shot };
        else working.push({ ...shot });
      } else if (!shotsEqual(previous, shot)) {
        // 修改只应用到事务内仍存在的项；若另一标签页刚删掉它，不复活旧图。
        const index = working.findIndex((item) => item.id === shot.id);
        if (index >= 0) {
          working[index] = { ...shot };
          updatedCount++;
        }
      }
    }
    return {
      next: working,
      meta: { added: addedCount, updated: updatedCount, deleted: deletedCount }
    };
  });
}

/** 新增一张截图：读取、去重检查、容量裁剪、写入全部在一个 readwrite 事务中完成。 */
export async function addScreenshot(
  videoKey: string,
  shot: ScreenshotNote
): Promise<SaveScreenshotsResult> {
  const normalized = normalizeShots([shot]);
  if (normalized.length !== 1) throw new Error('截图数据无效，未保存。');
  const incoming = normalized[0];
  if (!videoKey) throw new Error('缺少视频标识，无法保存截图。');
  return commitScreenshotChange(videoKey, (current) => {
    if (current.some((item) => item.id === incoming.id)) {
      throw new Error('相同 ID 的截图已存在，请刷新后重试。');
    }
    return { next: [...current, { ...incoming }], meta: { added: 1, updated: 0, deleted: 0 } };
  });
}

/** 只更新指定 shot 的批注/图片字段，不覆盖其他标签页对其他截图或同一截图其他字段的修改。 */
export async function updateScreenshot(
  videoKey: string,
  shotId: string,
  patch: ScreenshotPatch
): Promise<SaveScreenshotsResult> {
  if (!videoKey) throw new Error('缺少视频标识，无法保存截图。');
  if (!shotId) throw new Error('缺少截图 ID，无法更新截图。');
  if (patch.caption !== undefined && typeof patch.caption !== 'string') {
    throw new Error('截图批注格式无效，未保存。');
  }
  if (patch.dataUrl !== undefined && typeof patch.dataUrl !== 'string') {
    throw new Error('截图图片格式无效，未保存。');
  }
  if (patch.originalDataUrl !== undefined && typeof patch.originalDataUrl !== 'string') {
    throw new Error('截图原图格式无效，未保存。');
  }
  return commitScreenshotChange(videoKey, (current) => {
    const index = current.findIndex((shot) => shot.id === shotId);
    if (index < 0) throw new Error('截图不存在或已被其他标签页删除。');
    const next = current.slice();
    next[index] = {
      ...next[index],
      ...(patch.caption !== undefined ? { caption: patch.caption } : {}),
      ...(patch.dataUrl !== undefined ? { dataUrl: patch.dataUrl } : {}),
      ...(patch.originalDataUrl !== undefined ? { originalDataUrl: patch.originalDataUrl } : {})
    };
    return { next, meta: { added: 0, updated: 1, deleted: 0 } };
  });
}

/** 按 id 删除一张截图；不存在（例如已被另一标签页删除）时抛错供 UI 提示，不覆盖整组。 */
export async function deleteScreenshot(
  videoKey: string,
  shotId: string
): Promise<SaveScreenshotsResult> {
  if (!videoKey) throw new Error('缺少视频标识，无法删除截图。');
  if (!shotId) throw new Error('缺少截图 ID，无法删除截图。');
  return commitScreenshotChange(videoKey, (current) => {
    if (!current.some((shot) => shot.id === shotId)) {
      throw new Error('截图不存在或已被其他标签页删除。');
    }
    return {
      next: current.filter((shot) => shot.id !== shotId),
      meta: { added: 0, updated: 0, deleted: 1 }
    };
  });
}

export async function deleteScreenshots(videoKey: string): Promise<void> {
  if (!videoKey) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SCREENSHOTS_STORE_NAME, 'readwrite');
    tx.objectStore(SCREENSHOTS_STORE_NAME).delete(videoKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('删除截图失败。'));
    tx.onabort = () => reject(tx.error ?? new Error('删除截图失败。'));
  });
  knownLocalSnapshots.set(videoKey, []);
}

/** 仅供测试或排查存储占用。 */
export async function listStoredScreenshotBytes(): Promise<Array<{ videoKey: string; bytes: number }>> {
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(SCREENSHOTS_STORE_NAME, 'readonly');
    const req = tx.objectStore(SCREENSHOTS_STORE_NAME).getAll();
    req.onsuccess = () =>
      resolve(
        (req.result as ScreenshotRecord[]).map((item) => ({
          videoKey: item.videoKey,
          bytes: item.bytes || estimateShotsBytes(normalizeShots(item.shots))
        }))
      );
    req.onerror = () => reject(req.error ?? new Error('读取截图占用失败。'));
  });
}
