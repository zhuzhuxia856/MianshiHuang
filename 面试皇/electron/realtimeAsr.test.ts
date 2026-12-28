import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRealtimeAsrSession,
  validateRealtimeAsrUrl,
  type RealtimeAsrEvent,
  type RealtimePcmPacket,
} from './realtimeAsr';

class FakeSocket {
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('Socket is not open');
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent);
  }

  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

const packet: RealtimePcmPacket = {
  role: 'interviewer',
  sequence: 7,
  startMs: 700,
  endMs: 800,
  sampleRate: 16000,
  bytesBase64: Buffer.alloc(3200).toString('base64'),
};

function harness(config: Partial<Parameters<typeof createRealtimeAsrSession>[0]> = {}) {
  const sockets: FakeSocket[] = [];
  const events: RealtimeAsrEvent[] = [];
  const session = createRealtimeAsrSession({
    url: 'wss://asr.example/realtime',
    sessionId: 'session-1',
    model: 'realtime-asr',
    language: 'zh',
    apiKey: 'top-secret',
    ...config,
  }, event => events.push(event), {
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { session, sockets, events };
}

afterEach(() => vi.useRealTimers());

describe('realtime ASR gateway', () => {
  it('accepts only explicit secure remote or local WebSocket URLs', () => {
    expect(validateRealtimeAsrUrl('wss://asr.example/realtime')).toBe('wss://asr.example/realtime');
    expect(validateRealtimeAsrUrl('ws://127.0.0.1:3000/asr')).toBe('ws://127.0.0.1:3000/asr');
    expect(() => validateRealtimeAsrUrl('https://asr.example/v1')).toThrow('WSS');
    expect(() => validateRealtimeAsrUrl('ws://asr.example/asr')).toThrow('WSS');
    expect(() => validateRealtimeAsrUrl('wss://asr.example/asr?key=secret')).toThrow('查询参数');
    expect(() => validateRealtimeAsrUrl('wss://user:pass@asr.example/asr')).toThrow('凭证');
  });

  it('waits for session.ready and flushes queued PCM packets with a main-process-only key', async () => {
    const { session, sockets, events } = harness();
    const started = session.start();
    expect(session.sendPacket(packet)).toBe(true);
    expect(session.isReady()).toBe(false);
    sockets[0].open();
    expect(JSON.parse(sockets[0].sent[0])).toEqual({
      type: 'session.start', version: 1, sessionId: 'session-1', streamGeneration: 1,
      auth: { type: 'bearer', token: 'top-secret' },
      config: {
        model: 'realtime-asr', language: 'zh',
        audio: { codec: 'pcm16le', sampleRate: 16000, channels: 1 },
        roles: ['interviewer', 'self'],
      },
    });
    expect(sockets[0].sent).toHaveLength(1);
    sockets[0].message({ type: 'session.ready', sessionId: 'session-1', streamGeneration: 1 });
    await expect(started).resolves.toBeUndefined();
    expect(session.isReady()).toBe(true);
    expect(JSON.parse(sockets[0].sent[1])).toEqual({
      type: 'audio.packet', sessionId: 'session-1', role: 'interviewer',
      sequence: 7, startMs: 700, endMs: 800, codec: 'pcm16le', sampleRate: 16000,
      channels: 1, streamGeneration: 1, bytesBase64: packet.bytesBase64,
    });
    expect(events).toContainEqual({ type: 'status', status: 'ready', attempt: 0 });
    session.close();
  });

  it('routes partial and final results, rejecting stale generations and malformed role events', async () => {
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    sockets[0].message({ type: 'asr.activity', role: 'interviewer', startMs: 100 });
    sockets[0].message({ type: 'asr.result', role: 'interviewer', content: '请介绍', final: false, startMs: 100 });
    sockets[0].message({ type: 'asr.result', role: 'interviewer', content: '请介绍项目', final: true, startMs: 100, endMs: 900, utteranceId: 'u1', utteranceEnd: false });
    sockets[0].message({ type: 'asr.utterance.end', role: 'interviewer', endMs: 1700 });
    sockets[0].message({ type: 'asr.result', role: 'self', content: 'ignored', final: true, streamGeneration: 0 });
    sockets[0].message({ type: 'asr.result', role: 'candidate', content: 'ignored', final: true });
    sockets[0].message({ type: 'asr.encoder.reset', role: 'interviewer' });
    expect(events.filter(event => event.type === 'result')).toEqual([
      { type: 'result', role: 'interviewer', content: '请介绍', final: false, startMs: 100, endMs: undefined, utteranceId: undefined },
      { type: 'result', role: 'interviewer', content: '请介绍项目', final: true, startMs: 100, endMs: 900, utteranceId: 'u1', utteranceEnd: false },
    ]);
    expect(events).toContainEqual({ type: 'activity', role: 'interviewer', startMs: 100 });
    expect(events).toContainEqual({ type: 'utterance-end', role: 'interviewer', endMs: 1700 });
    expect(events).toContainEqual({ type: 'encoder-reset', role: 'interviewer' });
    session.close();
  });

  it('caps gateway transcription events to the persistence limit', async () => {
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    sockets[0].message({ type: 'asr.result', role: 'interviewer', content: '字'.repeat(6000), final: true });
    const result = events.find(event => event.type === 'result');
    expect(result?.type).toBe('result');
    if (result?.type === 'result') expect(result.content).toHaveLength(5000);
    session.close();
  });

  it('bounds audio queued during a handshake and signals backpressure', async () => {
    const { session, sockets, events } = harness({ maxBufferedBytes: 64 * 1024 });
    const started = session.start();
    let accepted = 0;
    for (let index = 0; index < 20; index++) {
      if (session.sendPacket({ ...packet, sequence: index })) accepted++;
    }
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThan(20);
    expect(events.some(event => event.type === 'backpressure')).toBe(true);
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    expect(sockets[0].sent.length).toBe(accepted + 1);
    session.close();
  });

  it('drains queued audio after the socket send buffer clears', async () => {
    vi.useFakeTimers();
    const { session, sockets } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    sockets[0].bufferedAmount = 512 * 1024;
    expect(session.sendPacket(packet)).toBe(true);
    expect(sockets[0].sent).toHaveLength(1);
    sockets[0].bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    expect(JSON.parse(sockets[0].sent[1]).sequence).toBe(7);
    session.close();
  });

  it('rejects first handshake timeout so the caller can switch to batch ASR', async () => {
    vi.useFakeTimers();
    const { session, events } = harness();
    const started = expect(session.start()).rejects.toThrow('连接或握手失败');
    await vi.advanceTimersByTimeAsync(10_000);
    await started;
    expect(session.isReady()).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', recoverable: false }));
    expect(events).toContainEqual({ type: 'status', status: 'closed', attempt: 0 });
  });

  it('reconnects an established session and advances the stream generation', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    sockets[0].drop();
    expect(session.isReady()).toBe(false);
    expect(session.sendPacket(packet)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    expect(JSON.parse(sockets[1].sent[0]).streamGeneration).toBe(2);
    sockets[1].message({ type: 'session.ready', streamGeneration: 2 });
    expect(JSON.parse(sockets[1].sent[1]).streamGeneration).toBe(2);
    expect(events).toContainEqual({ type: 'status', status: 'reconnecting', attempt: 1 });
    session.close();
  });

  it('rejects finish during reconnect instead of dropping queued tail audio silently', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    sockets[0].drop();
    expect(session.sendPacket(packet)).toBe(true);
    await expect(session.finish()).rejects.toThrow('尾部音频未发送');
    expect(events).toContainEqual({ type: 'status', status: 'closed', attempt: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(1);
  });

  it('rejects finish if the gateway disconnects before acknowledging session.end', async () => {
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    const finished = expect(session.finish()).rejects.toThrow('收尾时断开');
    sockets[0].drop();
    await finished;
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', recoverable: false }));
  });

  it('sends session.end after the last packet and keeps delivering final results until acknowledged', async () => {
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    expect(session.sendPacket(packet)).toBe(true);
    const finished = session.finish();
    expect(sockets[0].sent.map(body => JSON.parse(body).type)).toEqual([
      'session.start', 'audio.packet', 'session.end',
    ]);
    expect(session.sendPacket({ ...packet, sequence: 8 })).toBe(false);
    sockets[0].message({ type: 'asr.result', role: 'interviewer', content: '尾部转写', final: true });
    sockets[0].message({ type: 'session.ended' });
    await finished;
    expect(events).toContainEqual({
      type: 'result', role: 'interviewer', content: '尾部转写', final: true,
      startMs: undefined, endMs: undefined, utteranceId: undefined,
    });
    expect(events).toContainEqual({ type: 'status', status: 'closed', attempt: 0 });
  });

  it('rejects after the bounded drain timeout when a gateway omits session.ended', async () => {
    vi.useFakeTimers();
    const { session, sockets } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    const finished = expect(session.finish({ drainMs: 100 })).rejects.toThrow('等待最终识别超时');
    await vi.advanceTimersByTimeAsync(100);
    await finished;
    expect(session.isReady()).toBe(false);
  });

  it('still requires session.ended when a final result arrives before drain timeout', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    const finished = expect(session.finish({ drainMs: 100 })).rejects.toThrow('等待最终识别超时');
    sockets[0].message({ type: 'asr.result', role: 'interviewer', content: '最后一句', final: true });
    await vi.advanceTimersByTimeAsync(100);
    await finished;
    expect(events).toContainEqual(expect.objectContaining({ type: 'result', content: '最后一句', final: true }));
  });

  it('rejects a drain timeout when audio is still queued behind socket backpressure', async () => {
    vi.useFakeTimers();
    const { session, sockets } = harness();
    const started = session.start();
    sockets[0].open();
    sockets[0].message({ type: 'session.ready' });
    await started;
    sockets[0].bufferedAmount = 512 * 1024;
    expect(session.sendPacket(packet)).toBe(true);
    const finished = expect(session.finish({ drainMs: 100 })).rejects.toThrow('尾部音频未发送');
    await vi.advanceTimersByTimeAsync(100);
    await finished;
  });

  it('redacts the key in gateway errors and stops on authentication rejection', async () => {
    const { session, sockets, events } = harness();
    const started = expect(session.start()).rejects.toThrow('[密钥已隐藏]');
    sockets[0].open();
    sockets[0].message({ type: 'session.error', message: 'invalid top-secret top-secret' });
    await started;
    expect(JSON.stringify(events)).not.toContain('top-secret');
    expect(events).toContainEqual({ type: 'status', status: 'closed', attempt: 0 });

    const second = harness();
    const denied = expect(second.session.start()).rejects.toThrow('认证或权限失败');
    second.sockets[0].drop(1008);
    await denied;
    expect(second.sockets).toHaveLength(1);
  });
});
