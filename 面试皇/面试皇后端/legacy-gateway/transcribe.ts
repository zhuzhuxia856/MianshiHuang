export interface TranscribeInput {
  pcm: Buffer;
  model: string;
  language?: string;
  baseUrl?: string;
  apiKey: string | null;
  signal: AbortSignal;
}

export interface AsrProvider {
  transcribe(input: TranscribeInput): Promise<string>;
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const MAX_RESPONSE_BYTES = 64 * 1024;

export function transcriptionEndpoint(baseUrl = DEFAULT_BASE_URL): string {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error('Invalid ASR base URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Remote ASR base URL must use HTTPS');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('ASR base URL must not contain credentials or query parameters');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/audio\/transcriptions$/i, '');
  url.pathname = path + '/audio/transcriptions';
  return url.toString();
}

export function pcmToWav(pcm: Buffer): Buffer {
  if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > 16_000 * 2 * 30) {
    throw new Error('Invalid PCM16 audio length');
  }
  const wav = Buffer.allocUnsafe(44 + pcm.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_RESPONSE_BYTES) throw new Error('ASR response is too large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class BatchTranscriptionProvider implements AsrProvider {
  async transcribe(input: TranscribeInput): Promise<string> {
    const url = transcriptionEndpoint(input.baseUrl);
    if (!input.apiKey && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error('An ASR API key is required for a remote provider');
    }
    const form = new FormData();
    const wav = pcmToWav(input.pcm);
    form.append('file', new Blob([Uint8Array.from(wav)], { type: 'audio/wav' }), 'segment.wav');
    form.append('model', input.model);
    if (input.language) form.append('language', input.language);

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    input.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: input.apiKey ? { Authorization: 'Bearer ' + input.apiKey } : undefined,
        body: form,
      });
      const raw = await readLimited(response);
      if (!response.ok) {
        let detail = '';
        try {
          const body = JSON.parse(raw) as { error?: string | { message?: string }; message?: string };
          detail = typeof body.error === 'string' ? body.error : body.error?.message || body.message || '';
        } catch {
          detail = raw.startsWith('<') ? '' : raw;
        }
        detail = detail.replace(/[^\x20-\x7e\u4e00-\u9fff]/g, ' ').slice(0, 200);
        if (input.apiKey) detail = detail.replaceAll(input.apiKey, '[redacted]');
        throw new Error('ASR HTTP ' + response.status + (detail ? ': ' + detail : ''));
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new Error('ASR returned invalid JSON');
      }
      const text = body && typeof body === 'object' && 'text' in body ? body.text : undefined;
      if (typeof text !== 'string') throw new Error('ASR returned no text field');
      return text.trim().slice(0, 5000);
    } catch (error) {
      if (input.signal.aborted) throw new Error('ASR request cancelled');
      if (controller.signal.aborted) throw new Error('ASR request timed out');
      throw error;
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
    }
  }
}
