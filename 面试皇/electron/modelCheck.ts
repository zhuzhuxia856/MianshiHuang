import { deflateSync } from 'node:zlib';
import { getApiKey, getSettings } from './storage';
import { authorizeOwnModel, billingConfigured } from './billingClient';
import { resolveModelEndpoint } from './ai';
import { reasoningOptions } from '../shared/reasoning';
import type { ReasoningEffort } from '../shared/reasoning';

export type OwnModelCheckKind = 'stream' | 'vision' | 'effort';
export interface OwnModelCheckResult { ok: boolean; message: string }

const MAX_RESPONSE_CHARS = 1200;
const CHECK_TIMEOUT_MS = 45_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(name: string, data: Buffer): Buffer {
  const type = Buffer.from(name, 'ascii');
  const body = Buffer.concat([type, data]);
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), 8 + data.length);
  return result;
}

function fixedColorTestPng(): string {
  const width = 48;
  const height = 32;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const center = x >= 16 && x < 32 && y >= 8 && y < 24;
      const marker = x >= 3 && x < 8 && y >= 3 && y < 8;
      const offset = row + 1 + x * 4;
      const color = center ? [235, 87, 87] : marker ? [255, 255, 255] : [39, 174, 96];
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function cleanText(value: string, key: string | null): string {
  return (key ? value.replaceAll(key, '[密钥已隐藏]') : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_RESPONSE_CHARS);
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : '').join('');
}

function localEndpoint(endpoint: string): boolean {
  return LOCAL_HOSTS.has(new URL(endpoint).hostname);
}

function responseDetail(raw: string, key: string | null): string {
  try {
    const value = JSON.parse(raw) as { error?: unknown; message?: unknown; detail?: unknown };
    const error = value.error;
    const message = typeof error === 'string' ? error
      : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message
        : typeof value.message === 'string' ? value.message : typeof value.detail === 'string' ? value.detail : '';
    return cleanText(message, key);
  } catch {
    return raw.trimStart().startsWith('<') ? '' : cleanText(raw, key);
  }
}

async function assertResponse(response: Response, key: string | null): Promise<void> {
  if (response.ok) return;
  const detail = responseDetail(await response.text().catch(() => ''), key);
  const suffix = detail ? ` 服务返回：${detail}` : '';
  if (response.status === 401) throw new Error(`模型认证失败 (HTTP 401)。${suffix}`);
  if (response.status === 402 || response.status === 429) throw new Error(`模型额度不足或请求过于频繁 (HTTP ${response.status})。${suffix}`);
  if (response.status === 403) throw new Error(`模型服务拒绝访问 (HTTP 403)。${suffix}`);
  if (response.status === 404) throw new Error(`模型接口或模型名称不存在 (HTTP 404)。${suffix}`);
  if (response.status === 400 || response.status === 422) throw new Error(`模型不接受本次请求参数 (HTTP ${response.status})。${suffix}`);
  throw new Error(`模型请求失败 (HTTP ${response.status})。${suffix}`);
}

function extractJsonContent(body: unknown): string {
  if (!body || typeof body !== 'object' || !('choices' in body) || !Array.isArray(body.choices)) return '';
  const choice = body.choices[0] as { message?: { content?: unknown } } | undefined;
  return contentText(choice?.message?.content);
}

async function readJsonText(response: Response, key: string | null): Promise<string> {
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new Error('模型返回格式无效，预期 OpenAI 兼容 JSON 响应'); }
  if (body && typeof body === 'object' && 'error' in body && body.error) {
    throw new Error(responseDetail(JSON.stringify({ error: body.error }), key) || '模型服务返回错误');
  }
  const text = extractJsonContent(body).trim();
  if (!text) {
    const first = body && typeof body === 'object' && 'choices' in body && Array.isArray(body.choices)
      ? body.choices[0] as { finish_reason?: unknown } | undefined : undefined;
    if (first?.finish_reason === 'length') throw new Error('模型在生成文字前耗尽输出额度，请增大服务端输出限制后重试');
    throw new Error('模型没有返回文字');
  }
  return cleanText(text, key);
}

function describesFixture(text: string): boolean {
  const value = text.toLocaleLowerCase();
  const green = /绿色|绿底|绿色背景|green/.test(value);
  const red = /红色|红|red/.test(value);
  const white = /白色|白|white/.test(value);
  const square = /方块|正方形|色块|square|rectangle|box/.test(value);
  return green && red && white && square;
}

async function readStreamText(response: Response, key: string | null): Promise<string> {
  if (response.headers.get('content-type')?.includes('application/json')) {
    await response.json().catch(() => undefined);
    throw new Error('接口已响应，但没有返回流式数据');
  }
  if (!response.body) throw new Error('接口没有返回可读取的流式数据');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let dataLines: string[] = [];
  let answer = '';
  let finished = false;
  const dispatch = (): void => {
    if (!dataLines.length) return;
    const data = dataLines.join('\n');
    dataLines = [];
    if (data === '[DONE]') { finished = true; return; }
    let event: unknown;
    try { event = JSON.parse(data); } catch { throw new Error('模型流式响应格式无效'); }
    if (event && typeof event === 'object' && 'error' in event && event.error) {
      throw new Error(responseDetail(JSON.stringify({ error: event.error }), key) || '模型流式请求失败');
    }
    if (!event || typeof event !== 'object' || !('choices' in event) || !Array.isArray(event.choices)) return;
    const choice = event.choices[0] as { delta?: { content?: unknown }; message?: { content?: unknown } } | undefined;
    const text = contentText(choice?.delta?.content ?? choice?.message?.content);
    if (text) answer += text;
    if (answer.length > MAX_RESPONSE_CHARS * 4) throw new Error('模型回复过长，已停止验证');
  };
  try {
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        else if (!line.trim()) dispatch();
        newline = pending.indexOf('\n');
      }
    }
    pending += decoder.decode();
    if (pending.startsWith('data:')) dataLines.push(pending.slice(5).trimStart());
    dispatch();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!answer.trim()) throw new Error('流式接口已响应，但没有返回文字');
  return cleanText(answer, key);
}

async function requestWithResponse<T>(url: string, key: string | null, body: Record<string, unknown>, read: (response: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json', Accept: body.stream === true ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify(body),
    });
    await assertResponse(response, key);
    return await read(response);
  } catch (error) {
    if (timedOut || error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw new Error('模型验证请求超时');
    if (error instanceof TypeError) throw new Error('模型服务网络连接失败，请检查服务地址和网络连接');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function preparedConfig(): Promise<{ settings: ReturnType<typeof getSettings>; key: string | null; url: string }> {
  const settings = getSettings();
  if (!settings.llmModel.trim()) throw new Error('请先填写并保存模型名称');
  const url = resolveModelEndpoint(settings.llmBaseUrl, 'chat/completions');
  const isLocal = localEndpoint(url);
  if (!isLocal && settings.llmProviderMode !== 'custom') {
    throw new Error('此验证只调用自有模型，不会调用平台模型。请先选择并保存“自有模型”。');
  }
  const key = getApiKey('llm');
  if (!key && !isLocal) throw new Error('请先保存远程自有模型的 API Key');
  if (!isLocal && billingConfigured()) await authorizeOwnModel('test');
  return { settings, key, url };
}

function friendlyError(error: unknown, key: string | null): string {
  if (error instanceof Error) return cleanText(error.message, key) || '模型验证失败';
  return '模型验证失败';
}

export async function testOwnModel(kind: OwnModelCheckKind): Promise<OwnModelCheckResult> {
  let key: string | null = null;
  try {
    if (kind === 'effort') {
      const effort = getSettings().reasoningEffort as ReasoningEffort | undefined;
      if (!effort || effort === 'default') return { ok: true, message: '已自动跳过推理强度兼容测试。请先选择并保存 low、medium 或 high。' };
    }
    const config = await preparedConfig();
    key = config.key;
    if (kind === 'effort') {
      const effort = config.settings.reasoningEffort as ReasoningEffort | undefined;
      if (!effort || effort === 'default') return { ok: true, message: '已自动跳过推理强度兼容测试。请先选择并保存 low、medium 或 high。' };
      const text = await requestWithResponse(config.url, key, {
        model: config.settings.llmModel.trim(),
        stream: false,
        messages: [{ role: 'user', content: 'Reply with the single word READY.' }],
        max_tokens: 256,
        ...reasoningOptions(config.settings, true),
      }, (response) => readJsonText(response, key));
      return { ok: true, message: `请求已发送 reasoning_effort=${effort}，模型返回正常。此响应只能说明接口未拒绝请求，无法确认服务实际采用了该推理强度。模型回复：${text}` };
    }
    if (kind === 'stream') {
      const text = await requestWithResponse(config.url, key, {
        model: config.settings.llmModel.trim(),
        stream: true,
        messages: [{ role: 'user', content: 'Reply with the single word READY.' }],
        max_tokens: 128,
        ...reasoningOptions(config.settings, false),
      }, (response) => readStreamText(response, key));
      return { ok: true, message: `文本流式响应正常。模型回复：${text}` };
    }
    const visionModel = config.settings.visionModel.trim() || config.settings.llmModel.trim();
    const imageEndpoint = resolveModelEndpoint(config.settings.llmBaseUrl, 'chat/completions');
    const image = fixedColorTestPng();
    const text = await requestWithResponse(imageEndpoint, key, {
      model: visionModel,
      stream: false,
      messages: [
        { role: 'system', content: 'Describe only the colors and shapes in the supplied test image. Do not infer any user or real-world information.' },
        { role: 'user', content: [
          { type: 'text', text: 'This is a fixed synthetic model-check image. Identify its background color, central shape color, and small marker color.' },
          { type: 'image_url', image_url: { url: image, detail: 'low' } },
        ] },
      ],
      max_tokens: 128,
      ...reasoningOptions(config.settings, false),
    }, (response) => readJsonText(response, key));
    if (!describesFixture(text)) {
      return { ok: false, message: `模型已返回文字，但未能识别测试图中的绿底、红色方形和白色标记。模型回复：${text}` };
    }
    return { ok: true, message: `图片测试正常（${visionModel}）。模型回复：${text}` };
  } catch (error) {
    return { ok: false, message: friendlyError(error, key) };
  }
}
