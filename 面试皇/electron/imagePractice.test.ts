import { describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
vi.mock('./storage', () => ({
  getSettings: () => ({ llmProviderMode: 'platform', llmBaseUrl: 'http://127.0.0.1:1234/v1', llmModel: 'text-model', visionModel: 'vision-model' }),
  getApiKey: () => null,
}));
vi.mock('./billingClient', () => ({ billingConfigured: () => false, paidProviderRoute: vi.fn(), authorizeOwnModel: vi.fn() }));
vi.mock('./ai', () => ({ resolveModelEndpoint: (base: string) => `${base.replace(/\/$/, '')}/chat/completions` }));

import { solveImages, validateImagePracticeInput } from './imagePractice';

function jpegBase64(size = 6): string {
  const bytes = Buffer.alloc(Math.max(6, size));
  bytes[0] = 0xff; bytes[1] = 0xd8; bytes[2] = 0xff;
  bytes[bytes.length - 2] = 0xff; bytes[bytes.length - 1] = 0xd9;
  return bytes.toString('base64');
}

describe('image practice', () => {
  it('validates count, JPEG markers and total size', () => {
    expect(() => validateImagePracticeInput({ images: [], prompt: '', deep: false })).toThrow();
    expect(() => validateImagePracticeInput({ images: [Buffer.from('not-jpeg').toString('base64')], prompt: '', deep: false })).toThrow('JPEG');
    expect(() => validateImagePracticeInput({ images: [jpegBase64(1_500_001)], prompt: '', deep: false })).toThrow('1.5 MB');
    expect(() => validateImagePracticeInput({ images: [jpegBase64(), jpegBase64(), jpegBase64(), jpegBase64(), jpegBase64()], prompt: '', deep: false })).toThrow();
  });

  it('sends prompt separately and preserves image order as JPEG parts', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: '解析结果' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const first = jpegBase64();
    const second = jpegBase64(8);
    await expect(solveImages({ images: [first, second], prompt: '请比较两张图', deep: true }, new AbortController().signal)).resolves.toBe('解析结果');
    const request = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(request.stream).toBe(false);
    expect(request.messages[1].content).toBe('请比较两张图');
    expect(request.messages[2].content).toHaveLength(2);
    expect(request.messages[2].content[0].image_url.url).toBe(`data:image/jpeg;base64,${first}`);
    expect(request.messages[2].content[1].image_url.url).toBe(`data:image/jpeg;base64,${second}`);
  });
});
