import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SETTINGS_STORAGE_KEY,
  isLocalEndpoint,
  loadSettings,
  loadUsageStats,
  normalizeSettings,
  patchSettings,
  recordUsageStats,
  saveSettingsPreserving,
  setStorageMutationLocalMode
} from '../src/shared/storage';
import type { ExtensionSettings } from '../src/shared/types';

let store: Record<string, unknown> = {};
const delay = () => new Promise<void>((resolve) => setTimeout(resolve, Math.random() * 3));

function installChrome() {
  const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { id: 'test-extension' },
    storage: {
      local: {
        get: async (key: string) => {
          await delay();
          return key in store ? { [key]: clone(store[key]) } : {};
        },
        set: async (payload: Record<string, unknown>) => {
          await delay();
          for (const [key, value] of Object.entries(payload)) store[key] = clone(value);
        }
      }
    }
  };
}

beforeAll(() => {
  installChrome();
  setStorageMutationLocalMode();
});

beforeEach(() => {
  store = {
    [SETTINGS_STORAGE_KEY]: normalizeSettings({
      activeProfileId: 'a',
      profiles: [
        { id: 'a', name: 'A', baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm' },
        { id: 'b', name: 'B', baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm' }
      ]
    })
  };
});

describe('设置写入串行化与并发保护', () => {
  it('只把真正的本机地址识别为本地模型端点', () => {
    expect(isLocalEndpoint('http://localhost:11434/v1')).toBe(true);
    expect(isLocalEndpoint('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isLocalEndpoint('http://localhost.evil.example/v1')).toBe(false);
    expect(isLocalEndpoint('https://127.0.0.1.evil.example/v1')).toBe(false);
    expect(isLocalEndpoint('file:///etc/passwd')).toBe(false);
  });

  it('并发的局部设置更新不会互相覆盖', async () => {
    await Promise.all([
      patchSettings({ activeProfileId: 'b' }),
      patchSettings({ drawerWidth: 640 }),
      patchSettings({ theme: 'dark' }),
      patchSettings({ enableCommentCrossCheck: true })
    ]);
    const latest = await loadSettings();
    expect(latest.activeProfileId).toBe('b');
    expect(latest.drawerWidth).toBe(640);
    expect(latest.theme).toBe('dark');
    expect(latest.enableCommentCrossCheck).toBe(true);
  });

  it('选项页保存完整表单时保留抽屉刚更新的宽度，其余字段采用新表单', async () => {
    await patchSettings({ drawerWidth: 777 });
    const candidate: ExtensionSettings = {
      ...(await loadSettings()),
      drawerWidth: 400,
      theme: 'light',
      customPrompt: '新的自定义提示词',
      activeProfileId: 'a'
    };
    await saveSettingsPreserving(candidate, ['drawerWidth']);
    const latest = await loadSettings();
    expect(latest.drawerWidth).toBe(777);
    expect(latest.theme).toBe('light');
    expect(latest.customPrompt).toBe('新的自定义提示词');
    expect(latest.activeProfileId).toBe('a');
  });

  it('并发的用量累加不会丢计数或 token', async () => {
    await Promise.all(
      Array.from({ length: 12 }, () =>
        recordUsageStats({
          kind: 'chat',
          usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 }
        })
      )
    );
    const stats = await loadUsageStats();
    expect(stats.totalChats).toBe(12);
    expect(stats.promptTokens).toBe(12);
    expect(stats.completionTokens).toBe(24);
    expect(stats.totalTokens).toBe(36);
  });
});
