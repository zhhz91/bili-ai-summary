import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatHostAccessError,
  insecureEndpointReason,
  permissionPatternFromUrl,
  permissionPatternsForUrls,
  requestHostAccess,
  whisperDownloadPatterns
} from '../src/shared/net-permissions';

describe('按接口域名生成主机权限', () => {
  it('HTTPS 接口取 origin 并忽略端口、路径和大小写', () => {
    expect(permissionPatternFromUrl('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/*'
    );
    expect(permissionPatternFromUrl('  https://API.Example.com:8443/v1  ')).toBe(
      'https://api.example.com/*'
    );
    expect(permissionPatternFromUrl('https://example.com./v1')).toBe(
      'https://example.com/*'
    );
  });

  it('仅本机回环 HTTP 接口可按主机申请，局域网明文 HTTP 不再生成权限', () => {
    expect(permissionPatternFromUrl('http://localhost:11434/v1')).toBe('http://localhost/*');
    expect(permissionPatternFromUrl('http://127.0.0.1:8000/v1')).toBe(
      'http://127.0.0.1/*'
    );
    expect(permissionPatternFromUrl('http://192.168.1.8:11434/api/chat')).toBeNull();
    expect(permissionPatternFromUrl('http://models.lan.example/v1')).toBeNull();
    expect(permissionPatternFromUrl('http://localhost.evil.example/v1')).toBeNull();
  });

  it('只接受真实 http/https 主机，不把内建协议、文件地址或畸形主机当成权限模式', () => {
    const rejected = [
      '',
      '   ',
      'browser://local-whisper',
      'file:///etc/passwd',
      'ftp://example.com/model.bin',
      'javascript:alert(1)',
      'data:text/plain,hello',
      '/v1/chat/completions',
      'http://[::1]:11434/v1',
      'https://bad_host.example/v1',
      'https://-bad.example/v1',
      'https://bad-.example/v1',
      'https://example..com/v1'
    ];
    for (const raw of rejected) {
      expect(permissionPatternFromUrl(raw), raw).toBeNull();
    }
  });

  it('用户名密码前缀不会伪造主机，权限只落在 URL 的真实主机上', () => {
    expect(permissionPatternFromUrl('https://trusted.example@evil.example/v1')).toBe(
      'https://evil.example/*'
    );
  });

  it('传输层安全门：仅 HTTPS 或回环 HTTP 放行，并给出可读原因', () => {
    expect(insecureEndpointReason('https://api.deepseek.com/v1')).toBeNull();
    expect(insecureEndpointReason('http://localhost:11434/v1')).toBeNull();
    expect(insecureEndpointReason('http://127.0.0.1:11434/v1/chat/completions')).toBeNull();
    expect(insecureEndpointReason('http://192.168.1.8:11434/v1')).toContain('明文 HTTP');
    expect(insecureEndpointReason('http://api.example.com/v1')).toContain('HTTPS');
    expect(insecureEndpointReason('http://localhost.evil.example/v1')).toContain('明文 HTTP');
    expect(insecureEndpointReason('ftp://example.com/v1')).toContain('不受支持');
    expect(insecureEndpointReason('javascript:alert(1)')).toContain('不受支持');
    expect(insecureEndpointReason('')).toBeNull();
  });

  it('多个接口去重并保持原顺序，跳过无法申请的地址', () => {
    expect(
      permissionPatternsForUrls([
        'https://api.deepseek.com/v1',
        'browser://local-whisper',
        '',
        'https://api.deepseek.com/v2',
        'http://localhost:11434/v1',
        'http://localhost:8000/v1'
      ])
    ).toEqual(['https://api.deepseek.com/*', 'http://localhost/*']);
  });
});

describe('Whisper 下载源权限', () => {
  it('国内镜像同时覆盖主域与 CDN 子域', () => {
    expect(whisperDownloadPatterns('mirror')).toEqual([
      'https://hf-mirror.com/*',
      'https://*.hf-mirror.com/*'
    ]);
  });

  it('官方源同时覆盖 huggingface.co 与其下载 CDN', () => {
    expect(whisperDownloadPatterns('official')).toEqual([
      'https://huggingface.co/*',
      'https://*.huggingface.co/*',
      'https://*.hf.co/*'
    ]);
  });
});

describe('用户手势下申请主机权限', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('一次请求所有去重后的来源，获准后返回 granted', async () => {
    const request = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('chrome', { permissions: { request } });
    const access = await requestHostAccess([
      'https://api.example.com/*',
      null,
      'https://api.example.com/*',
      'https://hf-mirror.com/*'
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({
      origins: ['https://api.example.com/*', 'https://hf-mirror.com/*']
    });
    expect(access).toEqual({
      granted: true,
      origins: ['https://api.example.com/*', 'https://hf-mirror.com/*'],
      missing: []
    });
  });

  it('没有需要申请的来源时直接放行，不调用浏览器 API', async () => {
    const request = vi.fn();
    vi.stubGlobal('chrome', { permissions: { request } });
    const access = await requestHostAccess([null, undefined, '']);
    expect(request).not.toHaveBeenCalled();
    expect(access).toEqual({ granted: true, origins: [], missing: [] });
  });

  it('用户拒绝时保留未授权来源供界面提示', async () => {
    const request = vi.fn().mockResolvedValue(false);
    vi.stubGlobal('chrome', { permissions: { request } });
    const access = await requestHostAccess(['http://localhost/*']);
    expect(access.granted).toBe(false);
    expect(access.missing).toEqual(['http://localhost/*']);
    expect(access.error).toBeTruthy();
  });

  it('浏览器拒绝调用时返回错误原因而不是抛出未处理异常', async () => {
    const request = vi.fn().mockRejectedValue(new Error('must be called during a user gesture'));
    vi.stubGlobal('chrome', { permissions: { request } });
    const access = await requestHostAccess(['https://api.example.com/*']);
    expect(access.granted).toBe(false);
    expect(access.error).toContain('user gesture');
    expect(formatHostAccessError('测试连接', access)).toContain('https://api.example.com/*');
    expect(formatHostAccessError('测试连接', access)).toContain('允许');
  });
});
