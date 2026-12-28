import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { startLocalAsrGateway } from './server';
import { BatchTranscriptionProvider, pcmToWav, transcriptionEndpoint, type AsrProvider } from './transcribe';

type Gateway = Awaited<ReturnType<typeof startLocalAsrGateway>>;
const gateways: Gateway[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(gateways.splice(0).map(gateway => gateway.close()));
});

async function client(url: string) {
  const socket = new WebSocket(url);
  const messages: Record<string, unknown>[] = [];
  const listeners = new Set<() => void>();
  socket.addEventListener('message', event => {
    messages.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    for (const listener of listeners) listener();
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('WebSocket handshake failed')), { once: true });
  });
  const waitFor = (predicate: (message: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = messages.find(predicate);
      if (existing) return resolve(existing);
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error('Timed out waiting for gateway message'));
      }, 3000);
      const check = () => {
        const found = messages.find(predicate);
        if (!found) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve(found);
      };
      listeners.add(check);
    });
  return { socket, messages, waitFor };
}

function start(socket: WebSocket, baseUrl = 'http://127.0.0.1:9000/v1') {
  socket.send(JSON.stringify({
    type: 'session.start', version: 1, sessionId: 'test-session', streamGeneration: 1,
    config: {
      model: 'whisper-1', language: 'zh', baseUrl,
      audio: { codec: 'pcm16le', sampleRate: 16000, channels: 1 },
      roles: ['interviewer', 'self'],
    },
  }));
}

function packet(socket: WebSocket, role: 'self' | 'interviewer', sequence: number, amplitude: number, startMs = sequence * 100) {
  const pcm = Buffer.alloc(3200);
  for (let index = 0; index < pcm.length; index += 2) pcm.writeInt16LE(amplitude, index);
  socket.send(JSON.stringify({
    type: 'audio.packet', sessionId: 'test-session', streamGeneration: 1,
    role, sequence, startMs, endMs: startMs + 100,
    codec: 'pcm16le', sampleRate: 16000, channels: 1,
    bytesBase64: pcm.toString('base64'),
  }));
}

describe('local ASR gateway', () => {
  it('binds a random loopback port, validates the session, and closes cleanly', async () => {
    const provider: AsrProvider = { transcribe: vi.fn(async () => 'unused') };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    expect(gateway.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/asr$/);
    const { socket, waitFor } = await client(gateway.url);
    start(socket);
    await expect(waitFor(message => message.type === 'session.ready')).resolves.toMatchObject({
      sessionId: 'test-session', streamGeneration: 1,
    });
    socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
    await expect(waitFor(message => message.type === 'session.ended')).resolves.toBeDefined();
    expect(provider.transcribe).not.toHaveBeenCalled();
  });

  it('keeps the two audio roles separate and orders partial results before final results', async () => {
    const provider: AsrProvider = {
      transcribe: vi.fn(async ({ pcm }) => pcm.readInt16LE(0) === 1000 ? 'question' : 'answer'),
    };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, messages, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    for (let sequence = 0; sequence < 26; sequence++) packet(socket, 'interviewer', sequence, 1000);
    for (let sequence = 0; sequence < 10; sequence++) packet(socket, 'self', sequence, 2000);
    await waitFor(message => message.type === 'asr.activity' && message.role === 'self');
    expect(messages.filter(message => message.type === 'asr.activity')).toEqual([
      expect.objectContaining({ role: 'interviewer', startMs: 0 }),
      expect.objectContaining({ role: 'self', startMs: 0 }),
    ]);
    const partial = await waitFor(message => message.type === 'asr.result' &&
      message.role === 'interviewer' && message.final === false);
    expect(partial).toMatchObject({ content: 'question', startMs: 0, endMs: 2500 });
    for (let sequence = 26; sequence < 34; sequence++) packet(socket, 'interviewer', sequence, 0);
    const final = await waitFor(message => message.type === 'asr.result' &&
      message.role === 'interviewer' && message.final === true);
    expect(final).toMatchObject({ content: 'question', utteranceId: partial.utteranceId, utteranceEnd: true });
    socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
    await waitFor(message => message.type === 'session.ended');
    expect(messages.filter(message => message.type === 'asr.result').map(message =>
      [message.role, message.final])).toEqual([
      ['interviewer', false], ['interviewer', true], ['self', true],
    ]);
  });

  it('marks a 15 second continuous-speech result as a segment rather than a completed utterance', async () => {
    const provider: AsrProvider = { transcribe: vi.fn(async () => 'long question') };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, messages, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    for (let sequence = 0; sequence < 150; sequence++) packet(socket, 'interviewer', sequence, 1000);
    const segment = await waitFor(message => message.type === 'asr.result' && message.final === true);
    expect(segment).toMatchObject({ role: 'interviewer', endMs: 15000, utteranceEnd: false });
    for (let sequence = 150; sequence < 160; sequence++) packet(socket, 'interviewer', sequence, 1000);
    for (let sequence = 160; sequence < 168; sequence++) packet(socket, 'interviewer', sequence, 0);
    const completed = await waitFor(message => message.type === 'asr.result' &&
      message.final === true && message.utteranceEnd === true);
    expect(completed).toMatchObject({ role: 'interviewer', startMs: 15000, endMs: 16800 });
    expect(messages.filter(message => message.type === 'asr.activity')).toEqual([
      expect.objectContaining({ role: 'interviewer', startMs: 0 }),
    ]);
    expect(messages.some(message => message.type === 'asr.utterance.end')).toBe(false);
    socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
    await waitFor(message => message.type === 'session.ended');
  });

  it('emits a boundary after the last rollover transcript when silence follows immediately', async () => {
    const provider: AsrProvider = { transcribe: vi.fn(async () => 'long question') };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, messages, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    for (let sequence = 0; sequence < 150; sequence++) packet(socket, 'interviewer', sequence, 1000);
    await waitFor(message => message.type === 'asr.result' && message.final === true);
    const callsAfterSpeech = vi.mocked(provider.transcribe).mock.calls.length;
    for (let sequence = 150; sequence < 158; sequence++) packet(socket, 'interviewer', sequence, 0);
    const boundary = await waitFor(message => message.type === 'asr.utterance.end');
    expect(boundary).toMatchObject({ role: 'interviewer', endMs: 15800 });
    const resultIndex = messages.findIndex(message => message.type === 'asr.result' && message.final === true);
    const boundaryIndex = messages.findIndex(message => message.type === 'asr.utterance.end');
    expect(resultIndex).toBeGreaterThan(-1);
    expect(resultIndex).toBeLessThan(boundaryIndex);
    expect(messages[resultIndex]).toMatchObject({ utteranceEnd: false });
    expect(messages.filter(message => message.type === 'asr.activity')).toHaveLength(1);
    expect(provider.transcribe).toHaveBeenCalledTimes(callsAfterSpeech);
    socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
    await waitFor(message => message.type === 'session.ended');
  });

  it('announces the next utterance as soon as speech resumes after a completed pause', async () => {
    const provider: AsrProvider = { transcribe: vi.fn(async () => 'question') };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, messages, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    for (let sequence = 0; sequence < 9; sequence++) packet(socket, 'interviewer', sequence, 1000);
    for (let sequence = 9; sequence < 17; sequence++) packet(socket, 'interviewer', sequence, 0);
    await waitFor(message => message.type === 'asr.result' && message.final === true);
    packet(socket, 'interviewer', 17, 1000);
    await waitFor(message => message.type === 'asr.activity' && message.startMs === 1700);
    expect(messages.filter(message => message.type === 'asr.activity').map(message => message.startMs))
      .toEqual([0, 1700]);
    socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
    await waitFor(message => message.type === 'session.ended');
  });

  it('rejects invalid audio framing before calling the provider', async () => {
    const provider: AsrProvider = { transcribe: vi.fn(async () => 'unused') };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    socket.send(JSON.stringify({
      type: 'audio.packet', sessionId: 'test-session', streamGeneration: 1,
      role: 'self', sequence: 0, startMs: 0, endMs: 100, codec: 'opus',
      sampleRate: 16000, channels: 1, bytesBase64: Buffer.alloc(3200).toString('base64'),
    }));
    await expect(waitFor(message => message.type === 'session.error')).resolves.toMatchObject({
      message: 'Invalid audio.packet',
    });
    expect(provider.transcribe).not.toHaveBeenCalled();
  });

  it('rejects non-monotonic packet timestamps', async () => {
    const provider: AsrProvider = { transcribe: vi.fn(async () => 'unused') };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    packet(socket, 'self', 0, 1000);
    packet(socket, 'self', 1, 1000, 0);
    await expect(waitFor(message => message.type === 'session.error')).resolves.toMatchObject({
      message: 'Invalid audio.packet',
    });
    expect(provider.transcribe).not.toHaveBeenCalled();
  });

  it('delivers batch-derived ASR through a real local HTTP transcription endpoint', async () => {
    const upstreamRequests: Buffer[] = [];
    const upstream = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        expect(request.url).toBe('/v1/audio/transcriptions');
        upstreamRequests.push(Buffer.concat(chunks));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ text: 'What is a closure?' }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const address = upstream.address();
      if (!address || typeof address === 'string') throw new Error('Missing upstream address');
      const gateway = await startLocalAsrGateway();
      gateways.push(gateway);
      const { socket, waitFor } = await client(gateway.url);
      start(socket, 'http://127.0.0.1:' + address.port + '/v1');
      await waitFor(message => message.type === 'session.ready');
      for (let sequence = 0; sequence < 26; sequence++) packet(socket, 'interviewer', sequence, 1000);
      await waitFor(message => message.type === 'asr.result' && message.final === false);
      for (let sequence = 26; sequence < 34; sequence++) packet(socket, 'interviewer', sequence, 0);
      const final = await waitFor(message => message.type === 'asr.result' && message.final === true);
      expect(final).toMatchObject({ content: 'What is a closure?', role: 'interviewer' });
      expect(upstreamRequests).toHaveLength(2);
      expect(upstreamRequests[0].includes(Buffer.from('RIFF'))).toBe(true);
      expect(upstreamRequests[0].toString('utf8')).toContain('whisper-1');
      socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
      await waitFor(message => message.type === 'session.ended');
    } finally {
      await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    }
  });

  it('prioritizes a final result and finish over a stale, blocked partial request', async () => {
    let releaseFirst: (() => void) | undefined;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    let calls = 0;
    const provider: AsrProvider = {
      transcribe: vi.fn(async () => {
        calls++;
        if (calls === 1) await first;
        return 'recognized';
      }),
    };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, messages, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    for (let sequence = 0; sequence < 26; sequence++) packet(socket, 'interviewer', sequence, 1000);
    await vi.waitFor(() => expect(calls).toBe(1));
    for (let sequence = 26; sequence < 150; sequence++) packet(socket, 'interviewer', sequence, 1000);
    await expect(waitFor(message => message.type === 'asr.result' && message.final === true))
      .resolves.toMatchObject({ utteranceEnd: false, endMs: 15000 });
    expect(provider.transcribe).toHaveBeenCalledTimes(2);
    socket.send(JSON.stringify({ type: 'session.end', sessionId: 'test-session', streamGeneration: 1 }));
    await waitFor(message => message.type === 'session.ended');
    expect(messages.some(message => message.type === 'asr.result' && message.final === false)).toBe(false);
    releaseFirst?.();
    expect(provider.transcribe).toHaveBeenCalledTimes(2);
  });

  it('fails explicitly when a stalled provider fills the bounded final queue', async () => {
    const provider: AsrProvider = {
      transcribe: () => new Promise<string>(() => undefined),
    };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    for (let utterance = 0; utterance < 4; utterance++) {
      for (let offset = 0; offset < 9; offset++) {
        const sequence = utterance * 9 + offset;
        packet(socket, 'interviewer', sequence, offset === 0 ? 1000 : 0);
      }
    }
    await expect(waitFor(message => message.type === 'session.error')).resolves.toMatchObject({
      message: 'ASR provider is too slow; final transcription queue is full',
    });
  });

  it('times out a final request even when the provider ignores cancellation', async () => {
    let calls = 0;
    const provider: AsrProvider = {
      transcribe: () => {
        calls++;
        return new Promise<string>(() => undefined);
      },
    };
    const gateway = await startLocalAsrGateway({ provider });
    gateways.push(gateway);
    const { socket, waitFor } = await client(gateway.url);
    start(socket);
    await waitFor(message => message.type === 'session.ready');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let sequence = 0; sequence < 9; sequence++) {
      packet(socket, 'interviewer', sequence, sequence === 0 ? 1000 : 0);
    }
    for (let attempt = 0; attempt < 30 && calls === 0; attempt++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(16_000);
    vi.useRealTimers();
    await expect(waitFor(message => message.type === 'session.error')).resolves.toMatchObject({
      message: 'ASR provider timed out',
    });
  });

  it('rejects unmasked client frames with a WebSocket protocol close', async () => {
    const gateway = await startLocalAsrGateway({ provider: { transcribe: async () => '' } });
    gateways.push(gateway);
    const port = Number(new URL(gateway.url).port);
    const socket = createConnection({ host: '127.0.0.1', port });
    const received = new Promise<number>((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      let upgraded = false;
      const timer = setTimeout(() => reject(new Error('No protocol close')), 3000);
      socket.on('data', data => {
        buffer = Buffer.concat([buffer, data]);
        if (!upgraded) {
          const separator = buffer.indexOf('\r\n\r\n');
          if (separator < 0) return;
          expect(buffer.toString('ascii', 0, separator)).toContain('101 Switching Protocols');
          buffer = buffer.subarray(separator + 4);
          upgraded = true;
          socket.write(Buffer.from([0x81, 0x02, 0x7b, 0x7d]));
        }
        if (buffer.length >= 4 && buffer[0] === 0x88) {
          clearTimeout(timer);
          resolve(buffer.readUInt16BE(2));
        }
      });
      socket.on('error', reject);
    });
    await new Promise<void>(resolve => socket.once('connect', resolve));
    socket.write('GET /asr HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' +
      randomBytes(16).toString('base64') + '\r\n\r\n');
    await expect(received).resolves.toBe(1002);
    socket.destroy();
  });
});

describe('batch transcription adapter', () => {
  it('builds 16 kHz mono PCM16 WAV and an OpenAI-compatible multipart request', async () => {
    const wav = pcmToWav(Buffer.alloc(3200));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.length).toBe(3244);
    expect(transcriptionEndpoint('https://relay.example/v1/audio/transcriptions'))
      .toBe('https://relay.example/v1/audio/transcriptions');
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const form = init.body as FormData;
      expect(form.get('model')).toBe('whisper-1');
      expect(form.get('language')).toBe('zh');
      expect((form.get('file') as File).name).toBe('segment.wav');
      expect(init.headers).toEqual({ Authorization: 'Bearer secret' });
      return new Response(JSON.stringify({ text: 'recognized' }), {
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await new BatchTranscriptionProvider().transcribe({
      pcm: Buffer.alloc(3200), model: 'whisper-1', language: 'zh',
      baseUrl: 'https://relay.example/v1', apiKey: 'secret',
      signal: new AbortController().signal,
    });
    expect(result).toBe('recognized');
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/v1/audio/transcriptions');
  });

  it('redacts a credential echoed by an upstream error', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      error: { message: 'invalid secret' },
    }), { status: 401 }));
    await expect(new BatchTranscriptionProvider().transcribe({
      pcm: Buffer.alloc(3200), model: 'whisper-1',
      baseUrl: 'https://relay.example/v1', apiKey: 'secret',
      signal: new AbortController().signal,
    })).rejects.toThrow('invalid [redacted]');
  });
});
