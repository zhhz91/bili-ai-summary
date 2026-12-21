import { afterEach, describe, expect, it, vi } from 'vitest';
import { testModelConnection } from '../src/background/llm';
import {
  MAX_CONTINUATION_LIMIT,
  OUTPUT_BUDGET_RECOMMENDATIONS,
  getBudgetGuidance,
  getOutputBudgetTier,
  getRecommendedContinuationLimit,
  getRecommendedOutputTokens,
  normalizeContinuationMode
} from '../src/shared/budget';
import { createDefaultProfile, createDefaultSettings } from '../src/shared/presets';
import { normalizeSettings } from '../src/shared/storage';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const configuredProfile = {
  ...createDefaultProfile(),
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test-key',
  model: 'deepseek-chat'
};

describe('output budget recommendations and guidance', () => {
  it('recommends larger budgets for long-form modes and custom study/action presets', () => {
    expect(OUTPUT_BUDGET_RECOMMENDATIONS.classroom.tokens).toBe(6144);
    expect(getRecommendedOutputTokens('brief')).toBe(1536);
    expect(getRecommendedOutputTokens('standard')).toBe(3072);
    expect(getRecommendedOutputTokens('detailed')).toBe(4096);
    expect(getRecommendedOutputTokens('classroom')).toBe(6144);
    expect(getRecommendedOutputTokens('custom', 'mine')).toBe(4096);
    expect(getRecommendedOutputTokens('custom', 'study')).toBe(6144);
    expect(getRecommendedOutputTokens('custom', 'action')).toBe(6144);
    expect(getRecommendedOutputTokens('custom')).toBe(4096);
    expect(getRecommendedOutputTokens('brief', 'study')).toBe(1536);
  });

  it('maps token counts to tight, standard, ample and deep tiers at exact boundaries', () => {
    expect(getOutputBudgetTier(256).id).toBe('tight');
    expect(getOutputBudgetTier(2047).id).toBe('tight');
    expect(getOutputBudgetTier(2048).id).toBe('standard');
    expect(getOutputBudgetTier(4095).id).toBe('standard');
    expect(getOutputBudgetTier(4096).id).toBe('ample');
    expect(getOutputBudgetTier(6143).id).toBe('ample');
    expect(getOutputBudgetTier(6144).id).toBe('deep');
    expect(getOutputBudgetTier(6144).label).toBe('深度');
  });

  it('explains a below-recommended budget and the chosen continuation policy', () => {
    const settings = {
      ...createDefaultSettings(),
      defaultMode: 'standard' as const,
      continuationMode: 'auto' as const,
      maxContinuations: 2
    };
    const low = getBudgetGuidance(settings, 2048);
    expect(low.recommended).toBe(3072);
    expect(low.belowRecommended).toBe(true);
    expect(low.text).toContain('当前 2048 tokens 低于「标准总结」推荐值 3072');
    expect(low.text).toContain('开启自动续写（最多 2 次）');
    expect(low.text).toContain('预算越紧，分段越多');

    const enough = getBudgetGuidance(settings, 3072);
    expect(enough.belowRecommended).toBe(false);
    expect(enough.text).toContain('当前 3072 tokens 不低于「标准总结」推荐值 3072');

    const off = getBudgetGuidance(
      { ...settings, defaultMode: 'custom', customPromptPresetId: 'study', continuationMode: 'off' },
      4096
    );
    expect(off.recommended).toBe(6144);
    expect(off.belowRecommended).toBe(true);
    expect(off.text).toContain('低于「自定义模式」推荐值 6144');
    expect(off.text).toContain('自动续写关闭时，到上限只保留截断提示；可调高预算后重试');
  });

  it('chooses sensible continuation limits and normalizes only explicit auto mode', () => {
    expect(getRecommendedContinuationLimit('classroom')).toBe(2);
    expect(getRecommendedContinuationLimit('detailed')).toBe(2);
    expect(getRecommendedContinuationLimit('standard')).toBe(1);
    expect(getRecommendedContinuationLimit('brief')).toBe(1);
    expect(getRecommendedContinuationLimit('custom')).toBe(1);
    expect(MAX_CONTINUATION_LIMIT).toBe(4);
    expect(normalizeContinuationMode('auto')).toBe('auto');
    expect(normalizeContinuationMode('off')).toBe('off');
    expect(normalizeContinuationMode(undefined)).toBe('off');
    expect(normalizeContinuationMode('yes')).toBe('off');
  });
});

describe('v0.3 settings normalization and onboarding migration', () => {
  it('does not interrupt legacy configured users with the first-run wizard', () => {
    const configured = normalizeSettings({ profiles: [configuredProfile] });
    expect(configured.onboardingCompleted).toBe(true);
  });

  it('keeps brand-new or unconfigured legacy installs in onboarding', () => {
    expect(normalizeSettings(null).onboardingCompleted).toBe(false);
    expect(normalizeSettings({ profiles: [createDefaultProfile()] }).onboardingCompleted).toBe(false);
  });

  it('honors explicit onboarding flags even when the configuration is already filled in', () => {
    expect(
      normalizeSettings({ profiles: [configuredProfile], onboardingCompleted: false }).onboardingCompleted
    ).toBe(false);
    expect(
      normalizeSettings({ profiles: [createDefaultProfile()], onboardingCompleted: true }).onboardingCompleted
    ).toBe(true);
  });

  it('defaults new continuation/visual controls and preserves explicit values', () => {
    const defaults = normalizeSettings({ profiles: [configuredProfile] });
    expect(defaults.continuationMode).toBe('auto');
    expect(defaults.maxContinuations).toBe(2);
    expect(defaults.enableVisualEvidence).toBe(false);

    const explicit = normalizeSettings({
      profiles: [configuredProfile],
      continuationMode: 'off',
      maxContinuations: 3,
      enableVisualEvidence: true
    });
    expect(explicit.continuationMode).toBe('off');
    expect(explicit.maxContinuations).toBe(3);
    expect(explicit.enableVisualEvidence).toBe(true);

    expect(normalizeSettings({ continuationMode: 'bogus' }).continuationMode).toBe('auto');
    expect(normalizeSettings({ maxContinuations: 99 }).maxContinuations).toBe(4);
    expect(normalizeSettings({ maxContinuations: 0 }).maxContinuations).toBe(1);
    expect(normalizeSettings({ maxContinuations: 2.6 }).maxContinuations).toBe(3);
    expect(normalizeSettings({ maxContinuations: Number.NaN }).maxContinuations).toBe(2);
  });

  it('sanitizes profile token budgets to supported integer bounds', () => {
    const raw = {
      profiles: [
        { ...configuredProfile, id: 'low', maxTokens: 1 },
        { ...configuredProfile, id: 'high', maxTokens: 999999 },
        { ...configuredProfile, id: 'round', maxTokens: 3072.7 },
        { ...configuredProfile, id: 'nan', maxTokens: Number.NaN }
      ]
    };
    const normalized = normalizeSettings(raw);
    expect(normalized.profiles.map((profile) => profile.maxTokens)).toEqual([256, 32768, 3073, 4096]);
  });
});

describe('testModelConnection diagnostics', () => {
  const profile = { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-key', model: 'deepseek-chat' };

  function byId(result: Awaited<ReturnType<typeof testModelConnection>>) {
    return Object.fromEntries((result.checks ?? []).map((check) => [check.id, check]));
  }

  it('fails fast with field-specific fixes when required configuration is missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await testModelConnection({ baseUrl: '   ', apiKey: '  ', model: '' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.latencyMs).toBe(0);
    expect(result.error).toContain('缺少 Base URL');
    expect(result.error).toContain('缺少模型名称');
    expect(result.error).toContain('缺少 API Key');
    expect(result.checks).toEqual([
      { id: 'config', label: '配置完整性', status: 'fail', detail: '缺少 Base URL；缺少模型名称；缺少 API Key' }
    ]);
    expect(result.suggestedFixes).toHaveLength(3);
    expect(result.suggestedFixes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Base URL'),
        expect.stringContaining('模型 ID'),
        expect.stringContaining('API Key')
      ])
    );
  });

  it('allows a keyless localhost endpoint and validates the whole success path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: ' OK ' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await testModelConnection({
      baseUrl: ' http://localhost:11434/v1 ',
      apiKey: '',
      model: ' qwen2.5 '
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'qwen2.5', stream: false, max_tokens: 16, temperature: 0 });
    expect(body.messages).toEqual([{ role: 'user', content: '请仅回复 OK' }]);

    expect(result.ok).toBe(true);
    expect(result.replyPreview).toBe('OK');
    expect(result.error).toBeUndefined();
    expect(result.suggestedFixes).toEqual([]);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.checks?.every((check) => check.status === 'pass')).toBe(true);
    expect(result.checks?.map((check) => check.id)).toEqual([
      'config',
      'reachable',
      'auth',
      'model',
      'reply'
    ]);
  });

  it('refuses insecure non-local http endpoints before sending the API key', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await testModelConnection({
      baseUrl: 'http://api.example.com/v1',
      apiKey: 'sk-secret',
      model: 'deepseek-chat'
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('HTTPS');
    expect(result.checks?.map((check) => [check.id, check.status])).toEqual([
      ['config', 'pass'],
      ['reachable', 'fail']
    ]);
    expect(result.suggestedFixes?.join(' ')).toContain('HTTPS');
  });

  it.each([401, 403])('reports HTTP %s as an authentication or permission problem', async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'key rejected' } }), { status })
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await testModelConnection(profile);
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(status === 401 ? '鉴权失败' : '访问被拒绝');
    expect(result.error).toContain('key rejected');
    expect(checks.config.status).toBe('pass');
    expect(checks.reachable.status).toBe('pass');
    expect(checks.auth.status).toBe('fail');
    expect(checks.model).toBeUndefined();
    expect(result.suggestedFixes?.join(' ')).toContain('API Key');
  });

  it('distinguishes 404 (URL/model path) from auth failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not found', { status: 404 })));
    const result = await testModelConnection(profile);
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('接口或模型不存在（HTTP 404）');
    expect(checks.auth.status).toBe('warn');
    expect(checks.auth.detail).toContain('未能进入鉴权阶段');
    expect(checks.model.status).toBe('fail');
    expect(result.suggestedFixes?.join(' ')).toContain('Base URL');
  });

  it('surfaces rate limits or quota exhaustion as a warning with concrete next steps', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('slow down', { status: 429 })));
    const result = await testModelConnection(profile);
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('请求受限或额度不足（HTTP 429）');
    expect(checks.auth.status).toBe('pass');
    expect(checks.reply.status).toBe('warn');
    expect(result.suggestedFixes?.join(' ')).toContain('额度');
  });

  it('reports 400 model/parameter rejection and recognizes context-length hints', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('maximum context length exceeded', { status: 400 }))
    );
    const result = await testModelConnection(profile);
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(checks.auth.status).toBe('pass');
    expect(checks.model.status).toBe('fail');
    expect(checks.model.detail).toContain('模型名称或请求参数被拒绝（HTTP 400）');
    expect(result.suggestedFixes?.join(' ')).toContain('上下文参数不兼容');
  });

  it('reports server 5xx failures without claiming the key was verified', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 })));
    const result = await testModelConnection(profile);
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('AI 服务端异常（HTTP 502）');
    expect(checks.auth.status).toBe('warn');
    expect(checks.reply.status).toBe('fail');
    expect(result.suggestedFixes?.join(' ')).toContain('5xx');
  });

  it('turns fetch failures into reachability diagnostics, including local-service guidance', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const remote = await testModelConnection(profile);
    const remoteChecks = byId(remote);
    expect(remote.ok).toBe(false);
    expect(remote.error).toContain('无法连接到 AI 服务：fetch failed');
    expect(remote.error).toContain('代理配置');
    expect(remoteChecks.config.status).toBe('pass');
    expect(remoteChecks.reachable.status).toBe('fail');
    expect(remote.suggestedFixes?.join(' ')).toContain('Base URL');

    const local = await testModelConnection({
      baseUrl: 'http://localhost:11434/v1',
      apiKey: '',
      model: 'qwen2.5'
    });
    expect(local.error).toContain('本地模型服务已启动');
  });

  it('detects HTML or other non-JSON 200 responses instead of pretending success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('<html>login page</html>', { status: 200 }))
    );
    const result = await testModelConnection(profile);
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('无法解析为 JSON');
    expect(checks.auth.status).toBe('warn');
    expect(checks.reply.status).toBe('fail');
    expect(result.suggestedFixes?.join(' ')).toContain('OpenAI Chat Completions');
  });

  it('surfaces a 200 JSON error payload and an empty reply as distinct model failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'model not found' } }), { status: 200 })
      )
    );
    const apiError = await testModelConnection(profile);
    expect(apiError.ok).toBe(false);
    expect(apiError.error).toBe('AI 接口返回错误：model not found');
    expect(byId(apiError).model.status).toBe('fail');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 })
      )
    );
    const empty = await testModelConnection(profile);
    const checks = byId(empty);
    expect(empty.ok).toBe(false);
    expect(empty.error).toContain('返回了空内容');
    expect(checks.auth.status).toBe('pass');
    expect(checks.model.status).toBe('fail');
    expect(empty.suggestedFixes?.join(' ')).toContain('推理模型');
  });

  it('retries without enable_thinking only when a Qwen-compatible endpoint explicitly names thinking', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('enable_thinking is not supported', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 })
      );
    vi.stubGlobal('fetch', fetchMock);
    const result = await testModelConnection({
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-test',
      model: 'Qwen/Qwen3-8B'
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
    const second = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body)) as Record<string, unknown>;
    expect(first).toMatchObject({ enable_thinking: false, max_tokens: 16, temperature: 0 });
    expect(second).not.toHaveProperty('enable_thinking');
    expect(second).not.toHaveProperty('temperature');
    expect(second.max_tokens).toBe(128);
  });

  it('keeps structured 400 diagnostics when a disabled-thinking endpoint rejects another parameter', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('unsupported parameter temperature', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await testModelConnection({
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-test',
      model: 'Qwen/Qwen3-8B'
    });
    const checks = byId(result);
    expect(result.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.error).toContain('AI 请求失败（HTTP 400）');
    expect(checks.reachable.status).toBe('pass');
    expect(checks.auth.status).toBe('pass');
    expect(checks.model.status).toBe('fail');
    expect(result.suggestedFixes?.join(' ')).toContain('额外的请求参数');
  });
});
