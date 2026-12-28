import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, NativeImage } from 'electron';
import { getApiKey, getSettings } from './storage';
import { captureVisionScreenshot, streamVisionAnswer, type VisionScreenshot } from './vision';
import { authorizeOwnModel, billingConfigured, paidProviderRoute } from './billingClient';

const electronMock = vi.hoisted(() => ({
  getSources: vi.fn(),
  getCursorScreenPoint: vi.fn(),
  getDisplayNearestPoint: vi.fn(),
}));

vi.mock('electron', () => ({
  desktopCapturer: { getSources: electronMock.getSources },
  screen: {
    getCursorScreenPoint: electronMock.getCursorScreenPoint,
    getDisplayNearestPoint: electronMock.getDisplayNearestPoint,
  },
}));

vi.mock('./storage', () => ({ getApiKey: vi.fn(), getSettings: vi.fn() }));
vi.mock('./billingClient', () => ({
  billingConfigured: vi.fn(() => false),
  paidProviderRoute: vi.fn(),
  authorizeOwnModel: vi.fn(),
}));

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const screenshot: VisionScreenshot = { jpegBase64: jpeg.toString('base64'), width: 1280, height: 720, displayId: '7' };

function image(width: number, height: number): NativeImage {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: ({ width: nextWidth, height: nextHeight }: { width: number; height: number }) => image(nextWidth, nextHeight),
    toJPEG: () => jpeg,
  } as unknown as NativeImage;
}

function windowMock(): BrowserWindow & { hide: ReturnType<typeof vi.fn>; showInactive: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> } {
  const window = {
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => true),
    hide: vi.fn(),
    showInactive: vi.fn(),
    focus: vi.fn(),
  };
  return window as unknown as BrowserWindow & { hide: typeof window.hide; showInactive: typeof window.showInactive; focus: typeof window.focus };
}

beforeEach(() => {
  vi.mocked(billingConfigured).mockReturnValue(false);
  vi.mocked(getSettings).mockReturnValue({
    asrBaseUrl: 'https://relay.example/v1',
    asrModel: 'whisper-1',
    realtimeAsrUrl: '',
    realtimeAsrModel: '',
    llmBaseUrl: 'https://relay.example/v1',
    llmModel: 'text-only-model',
    visionModel: 'vision-model',
    position: '',
    language: 'zh',
    captureSystemAudio: false,
    contentProtection: true,
  } as ReturnType<typeof getSettings>);
  vi.mocked(getApiKey).mockReturnValue('test-secret');
  electronMock.getCursorScreenPoint.mockReturnValue({ x: 2200, y: 400 });
  electronMock.getDisplayNearestPoint.mockReturnValue({ id: 7, size: { width: 3840, height: 2160 } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('captureVisionScreenshot', () => {
  it('captures the display under the cursor while hiding and restoring visible app windows', async () => {
    electronMock.getSources.mockResolvedValue([
      { display_id: '3', thumbnail: image(2048, 1152) },
      { display_id: '7', thumbnail: image(2048, 1152) },
    ]);
    const window = windowMock();

    const result = await captureVisionScreenshot([window]);

    expect(electronMock.getDisplayNearestPoint).toHaveBeenCalledWith({ x: 2200, y: 400 });
    expect(electronMock.getSources).toHaveBeenCalledWith({ types: ['screen'], thumbnailSize: { width: 2048, height: 1152 } });
    expect(window.hide).toHaveBeenCalledOnce();
    expect(window.showInactive).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
    expect(result).toEqual({ jpegBase64: jpeg.toString('base64'), width: 2048, height: 1152, displayId: '7' });
  });

  it('restores the window when the cursor display has no matching source', async () => {
    electronMock.getSources.mockResolvedValue([
      { display_id: '3', thumbnail: image(2048, 1152) },
      { display_id: '4', thumbnail: image(2048, 1152) },
    ]);
    const window = windowMock();

    await expect(captureVisionScreenshot([window])).rejects.toThrow('鼠标所在显示器');
    expect(window.showInactive).toHaveBeenCalledOnce();
  });

  it('resizes and recompresses an oversized capture', async () => {
    const hugeImage = (width: number, height: number): NativeImage => ({
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      resize: ({ width: nextWidth, height: nextHeight }: { width: number; height: number }) => hugeImage(nextWidth, nextHeight),
      toJPEG: (quality: number) => quality > 55 ? Buffer.alloc(1_600_000) : jpeg,
    }) as unknown as NativeImage;
    electronMock.getSources.mockResolvedValue([{ display_id: '7', thumbnail: hugeImage(3000, 2000) }]);

    const result = await captureVisionScreenshot([]);

    expect(result.width).toBe(2048);
    expect(result.height).toBe(1365);
    expect(result.jpegBase64).toBe(jpeg.toString('base64'));
  });
});

describe('streamVisionAnswer', () => {
  it('authorizes screenshot and deep answers before calling a custom vision model', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...getSettings(), llmProviderMode: 'custom' });
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: '截图回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    for (const mode of ['standard', 'deep'] as const) {
      await expect(streamVisionAnswer(screenshot, '', undefined, mode, new AbortController().signal, vi.fn()))
        .resolves.toBe('截图回答');
    }
    expect(authorizeOwnModel).toHaveBeenCalledTimes(2);
    expect(paidProviderRoute).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://relay.example/v1/chat/completions'));
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-secret' });
  });

  it('sends JPEG to the configured vision model and emits UTF-8 SSE deltas', async () => {
    const source = 'data: {"choices":[{"delta":{"content":"第一步"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"：解题"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    const bytes = new TextEncoder().encode(source);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 5) controller.enqueue(bytes.slice(offset, offset + 5));
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const onDelta = vi.fn();

    await expect(streamVisionAnswer(screenshot, '前端开发', '解释代码', 'deep', new AbortController().signal, onDelta))
      .resolves.toBe('第一步：解题');
    expect(onDelta.mock.calls.map(([part]) => part)).toEqual(['第一步', '：解题']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/v1/chat/completions');
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toMatchObject({ Authorization: 'Bearer test-secret' });
    const payload = JSON.parse(request.body as string);
    expect(payload.model).toBe('vision-model');
    expect(payload.max_tokens).toBeUndefined();
    expect(payload.messages[0].content).toContain('解题步骤');
    expect(payload.messages[1].content[0].text).toContain('解释代码');
    expect(payload.messages[1].content[1].image_url.url).toBe(`data:image/jpeg;base64,${screenshot.jpegBase64}`);
  });

  it('uses the general model when no visual model is specified and accepts JSON fallback', async () => {
    vi.mocked(getSettings).mockReturnValue({ ...getSettings(), visionModel: '' } as ReturnType<typeof getSettings>);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '答案' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const onDelta = vi.fn();

    await expect(streamVisionAnswer(screenshot, '', undefined, 'standard', new AbortController().signal, onDelta)).resolves.toBe('答案');
    expect(onDelta).toHaveBeenCalledWith('答案');
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).model).toBe('text-only-model');
  });

  it('redacts the saved API key from service errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'test-secret invalid' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })));

    const error = await streamVisionAnswer(screenshot, '', undefined, 'standard', new AbortController().signal, vi.fn())
      .then(() => { throw new Error('Expected request to fail'); }, (reason: unknown) => reason as Error);
    expect(error.message).toContain('[密钥已隐藏]');
    expect(error.message).not.toContain('test-secret');
  });

  it('stops emitting deltas after cancellation', async () => {
    const body = new Response('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\ndata: {"choices":[{"delta":{"content":"第二段"}}]}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(body));
    const controller = new AbortController();
    const onDelta = vi.fn(() => controller.abort());

    await expect(streamVisionAnswer(screenshot, '', undefined, 'standard', controller.signal, onDelta))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(onDelta).toHaveBeenCalledTimes(1);
  });
});
