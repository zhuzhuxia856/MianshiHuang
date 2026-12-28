import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '../shared/contracts';
import { getApiKey, getSettings } from './storage';
import { authorizeOwnModel, billingConfigured } from './billingClient';
import { testOwnModel } from './modelCheck';

vi.mock('./storage', () => ({ getApiKey: vi.fn(), getSettings: vi.fn() }));
vi.mock('./billingClient', () => ({
  authorizeOwnModel: vi.fn(),
  billingConfigured: vi.fn(() => false),
}));

const settings: Settings = {
  llmProviderMode: 'custom',
  xfyunAppId: '', xfyunAccessKeyId: '', asrBaseUrl: 'https://relay.example/v1', asrModel: 'whisper-1',
  realtimeAsrUrl: '', realtimeAsrModel: '', localAsrGateway: false,
  llmBaseUrl: 'https://relay.example/v1', llmModel: 'local-model', visionModel: 'vision-local',
  position: '', language: 'zh', silenceSeconds: 5, triggerPhrases: '', programmingLanguage: '',
  answerFormat: 'direct', customPrompt: '', answerWindowDisplay: 'auto', answerWindowAutoOpen: false,
  captureSystemAudio: false, microphoneDeviceId: '', interviewerDeviceId: '', contentProtection: false,
  reasoningEffort: 'default',
};

function eventStream(...events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

beforeEach(() => {
  vi.mocked(billingConfigured).mockReturnValue(false);
  vi.mocked(authorizeOwnModel).mockResolvedValue(undefined);
  vi.mocked(getSettings).mockReturnValue({ ...settings });
  vi.mocked(getApiKey).mockReturnValue('unit-test-api-key');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('testOwnModel', () => {
  it('checks a saved custom model stream directly and returns its text', async () => {
    const fetchMock = vi.fn().mockResolvedValue(eventStream(
      'data: {"choices":[{"delta":{"content":"REA"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"DY"}}]}\n\n',
      'data: [DONE]\n\n',
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testOwnModel('stream')).resolves.toEqual({ ok: true, message: '文本流式响应正常。模型回复：READY' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/v1/chat/completions');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer unit-test-api-key', Accept: 'text/event-stream' });
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'local-model', stream: true });
    expect(authorizeOwnModel).not.toHaveBeenCalled();
  });

  it('checks only a generated fixed-color fixture for vision', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'Green background, a red square, and a white marker.' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testOwnModel('vision')).resolves.toMatchObject({ ok: true });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body)) as { model: string; stream: boolean; messages: { content: Array<{ image_url?: { url?: string } }> }[] };
    expect(body.model).toBe('vision-local');
    expect(body.stream).toBe(false);
    const dataUrl = body.messages[1].content[1].image_url?.url ?? '';
    expect(dataUrl).toMatch(/^data:image\/png;base64,/);
    const png = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.length).toBeLessThan(1024);
    expect(JSON.stringify(body)).not.toContain('screen');
  });

  it('reports a vision mismatch when returned text does not describe the fixture', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'The image is blank.' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));

    await expect(testOwnModel('vision')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('未能识别测试图') });
  });

  it('skips effort compatibility without making a request when default is selected', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...settings, reasoningEffort: 'default' });

    await expect(testOwnModel('effort')).resolves.toEqual({ ok: true, message: '已自动跳过推理强度兼容测试。请先选择并保存 low、medium 或 high。' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authorizeOwnModel).not.toHaveBeenCalled();
  });

  it('authorizes the own-model test route then sends explicit reasoning effort directly', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...settings, reasoningEffort: 'high' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'READY' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await testOwnModel('effort');
    expect(result.ok).toBe(true);
    expect(result.message).toContain('reasoning_effort=high');
    expect(result.message).toContain('无法确认服务实际采用了该推理强度');
    expect(authorizeOwnModel).toHaveBeenCalledWith('test');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toMatchObject({ reasoning_effort: 'high' });
  });

  it('never uses a platform route for an online platform model selection', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...settings, llmProviderMode: 'platform' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(testOwnModel('stream')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('不会调用平台模型') });
    expect(authorizeOwnModel).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows a saved local endpoint without an API key', async () => {
    vi.mocked(getSettings).mockReturnValue({ ...settings, llmBaseUrl: 'http://127.0.0.1:1234/v1', visionModel: '' });
    vi.mocked(getApiKey).mockReturnValue(null);
    const fetchMock = vi.fn().mockResolvedValue(eventStream('data: {"choices":[{"delta":{"content":"READY"}}]}\n\ndata: [DONE]\n\n'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testOwnModel('stream')).resolves.toMatchObject({ ok: true });
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:1234/v1/chat/completions');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).not.toHaveProperty('Authorization');
  });

  it('redacts the saved key from server error text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'bad unit-test-api-key' } }), {
      status: 401, headers: { 'Content-Type': 'application/json' },
    })));

    const result = await testOwnModel('stream');
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain('unit-test-api-key');
    expect(result.message).toContain('[密钥已隐藏]');
  });
});
