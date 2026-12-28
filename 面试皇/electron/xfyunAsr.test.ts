import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RealtimeAsrEvent, RealtimePcmPacket } from './realtimeAsr';
import { buildXfyunAsrUrl, createXfyunAsrSession, type XfyunAsrConfig } from './xfyunAsr';

const config: XfyunAsrConfig = {
  sessionId: 'practice-1',
  appId: 'my-app',
  accessKeyId: 'my-key',
  accessKeySecret: 'very-secret',
  language: 'zh',
};

class FakeSocket {
  readyState = 0;
  bufferedAmount = 0;
  sent: (string | Buffer)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  send(data: string | Buffer) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  open(sessionId: string) {
    this.readyState = 1;
    this.onopen?.();
    this.message({ msg_type: 'action', data: { sessionId } });
  }

  message(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

function packet(role: 'self' | 'interviewer', sequence = 0, startMs = 100): RealtimePcmPacket {
  return {
    role, sequence, startMs, endMs: startMs + 100, sampleRate: 16000,
    bytesBase64: Buffer.alloc(3200, role === 'self' ? 7 : 9).toString('base64'),
  };
}

function result(content: string, type: '0' | '1', segId = 0, ls = false) {
  return {
    msg_type: 'result', res_type: 'asr', data: {
      seg_id: segId, cn: { st: { type, bg: 50, ed: 500,
        rt: [{ ws: [...content].map((w) => ({ cw: [{ w }] })) }] } }, ls,
    },
  };
}

function harness(monotonicNow: () => number = () => Date.now()) {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const events: RealtimeAsrEvent[] = [];
  let nextUuid = 0;
  const session = createXfyunAsrSession(config, (event) => events.push(event), {
    socketFactory: (url) => {
      urls.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    now: () => new Date('2026-10-17T05:30:00.000Z'),
    uuid: () => `uuid-${++nextUuid}`,
    monotonicNow,
  });
  return { session, sockets, urls, events };
}

afterEach(() => vi.useRealTimers());

describe('iFlytek realtime ASR adapter', () => {
  it('signs sorted encoded parameters with HMAC-SHA1 and omits the secret', () => {
    const url = new URL(buildXfyunAsrUrl(config, new Date('2026-10-17T05:30:00.000Z'), 'uuid-1'));
    expect(`${url.origin}${url.pathname}`).toBe('wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1');
    expect(url.searchParams.get('lang')).toBe('autodialect');
    expect(url.searchParams.get('audio_encode')).toBe('pcm_s16le');
    expect(url.searchParams.get('samplerate')).toBe('16000');
    expect(url.searchParams.get('utc')).toBe('2026-10-17T13:30:00+0800');
    expect(url.href).not.toContain(config.accessKeySecret);
    const signed = [...url.searchParams.entries()].filter(([key]) => key !== 'signature')
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
    expect(url.searchParams.get('signature')).toBe(
      createHmac('sha1', config.accessKeySecret).update(signed).digest('base64'),
    );
  });

  it('waits for the authenticated started response and keeps the self stream alive', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].readyState = 1;
    sockets[0].onopen?.();
    expect(session.isReady()).toBe(false);
    sockets[0].message({ action: 'started', data: { sessionId: 'server-self' } });
    await started;
    expect(session.isReady()).toBe(true);
    expect(sockets[0].sent[0]).toEqual(Buffer.alloc(1280));
    await vi.advanceTimersByTimeAsync(80);
    expect(sockets[0].sent).toHaveLength(3);
    expect(events).toContainEqual({ type: 'status', status: 'ready', attempt: 0 });
    session.close();
  });

  it('repackages 100 ms packets into binary 40 ms frames at real-time pace', async () => {
    vi.useFakeTimers();
    const { session, sockets } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    expect(session.sendPacket(packet('self'))).toBe(true);
    expect(session.sendPacket(packet('self', 1, 200))).toBe(true);
    expect(sockets[0].sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets[0].sent).toHaveLength(6);
    expect(sockets[0].sent.slice(1)).toEqual(Array.from({ length: 5 }, () => Buffer.alloc(1280, 7)));
    session.close();
  });

  it('corrects small timer delays against the first frame without a catch-up burst', async () => {
    vi.useFakeTimers();
    let clockDelay = 0;
    const { session, sockets } = harness(() => Date.now() + clockDelay);
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    session.sendPacket(packet('self'));
    session.sendPacket(packet('self', 1, 200));

    clockDelay = 7;
    await vi.advanceTimersByTimeAsync(40);
    expect(sockets[0].sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(32);
    expect(sockets[0].sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets[0].sent).toHaveLength(3);
    session.close();

    const slow = harness(() => Date.now() + clockDelay);
    const slowStarted = slow.session.start();
    slow.sockets[0].open('server-slow');
    await slowStarted;
    slow.session.sendPacket(packet('self'));
    slow.session.sendPacket(packet('self', 1, 200));
    clockDelay += 200;
    await vi.advanceTimersByTimeAsync(40);
    expect(slow.sockets[0].sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(39);
    expect(slow.sockets[0].sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(slow.sockets[0].sent).toHaveLength(3);
    slow.session.close();
  });

  it('creates the interviewer stream only when needed and keeps roles isolated', async () => {
    vi.useFakeTimers();
    const { session, sockets, urls, events } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    expect(sockets).toHaveLength(1);
    expect(session.sendPacket(packet('interviewer'))).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(urls[0]).not.toBe(urls[1]);
    sockets[1].open('server-other');
    expect(sockets[1].sent[0]).toEqual(Buffer.alloc(1280, 9));
    sockets[1].message(result('对方', '0'));
    sockets[0].message(result('自己', '0'));
    expect(events.filter((event) => event.type === 'result')).toEqual([
      expect.objectContaining({ role: 'interviewer', content: '对方', final: true }),
      expect.objectContaining({ role: 'self', content: '自己', final: true }),
    ]);
    session.close();
  });

  it('emits interim text and only persists a confirmed result once', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    session.sendPacket(packet('self'));
    sockets[0].message(result('初稿', '1'));
    sockets[0].message(result('正式结果', '0'));
    sockets[0].message(result('正式结果', '0'));
    const results = events.filter((event) => event.type === 'result');
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual(expect.objectContaining({ content: '初稿', final: false, utteranceId: 'self:0' }));
    expect(results[1]).toEqual(expect.objectContaining({ content: '正式结果', final: true, utteranceEnd: false,
      startMs: 110, endMs: 560, utteranceId: 'self:0' }));
    session.close();
  });

  it('groups two confirmed segments in one spoken interviewer turn into one boundary', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    session.sendPacket(packet('interviewer', 0, 100));
    sockets[1].open('server-other');
    sockets[1].message(result('请介绍', '0', 1));
    sockets[1].message(result('项目经验', '0', 2));
    expect(events.filter((event) => event.type === 'utterance-end')).toHaveLength(0);
    for (let index = 0; index < 8; index++) {
      const silent = packet('interviewer', index + 1, 200 + index * 100);
      silent.bytesBase64 = Buffer.alloc(3200).toString('base64');
      session.sendPacket(silent);
    }
    await vi.advanceTimersByTimeAsync(299);
    expect(events.filter((event) => event.type === 'utterance-end')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter((event) => event.type === 'utterance-end')).toEqual([
      { type: 'utterance-end', role: 'interviewer', endMs: 600 },
    ]);
    expect(events.filter((event) => event.type === 'result' && event.final)).toHaveLength(2);
    expect(events).toContainEqual({ type: 'activity', role: 'interviewer', startMs: 100 });
    session.close();
  });

  it('waits for a late confirmed result after silence before ending the utterance', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    session.sendPacket(packet('interviewer', 0, 100));
    sockets[1].open('server-other');
    for (let index = 0; index < 8; index++) {
      const silent = packet('interviewer', index + 1, 200 + index * 100);
      silent.bytesBase64 = Buffer.alloc(3200).toString('base64');
      session.sendPacket(silent);
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(events.some((event) => event.type === 'utterance-end')).toBe(false);
    sockets[1].message(result('迟到的结果', '0', 1));
    await vi.advanceTimersByTimeAsync(300);
    expect(events.filter((event) => event.type === 'utterance-end')).toHaveLength(1);
    session.close();
  });

  it('ends each active role using its service session ID and waits for last frames', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    session.sendPacket(packet('self'));
    session.sendPacket(packet('interviewer'));
    sockets[1].open('server-other');
    const finished = session.finish({ drainMs: 1000 });
    await vi.advanceTimersByTimeAsync(200);
    expect(JSON.parse(sockets[0].sent.at(-1) as string)).toEqual({ end: true, sessionId: 'server-self' });
    expect(JSON.parse(sockets[1].sent.at(-1) as string)).toEqual({ end: true, sessionId: 'server-other' });
    sockets[0].message(result('我的尾部', '0', 1, true));
    sockets[1].message(result('对方尾部', '0', 1, true));
    await finished;
    expect(session.isReady()).toBe(false);
    expect(events.filter((event) => event.type === 'utterance-end')).toEqual([
      expect.objectContaining({ role: 'self' }),
      expect.objectContaining({ role: 'interviewer' }),
    ]);
  });

  it('bounds buffered audio and reports backpressure', async () => {
    const { session, sockets, events } = harness();
    const started = session.start();
    let accepted = 0;
    for (let index = 0; index < 100; index++) {
      if (session.sendPacket(packet('self', index, index * 100))) accepted++;
    }
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThan(100);
    expect(events.some((event) => event.type === 'backpressure')).toBe(true);
    sockets[0].open('server-self');
    await started;
    session.close();
  });

  it('reports credential errors without exposing server text or signed URLs', async () => {
    const { session, sockets, events } = harness();
    const started = expect(session.start()).rejects.toThrow('35001');
    sockets[0].readyState = 1;
    sockets[0].message({ action: 'error', code: '35001', desc: 'very-secret https://signed.example' });
    await started;
    expect(JSON.stringify(events)).not.toContain('very-secret');
    expect(JSON.stringify(events)).not.toContain('signed.example');
    expect(session.isReady()).toBe(false);
  });

  it('treats a non-normal frc response as an error even without normal:false', async () => {
    const { session, sockets, events } = harness();
    const started = expect(session.start()).rejects.toThrow('35001');
    sockets[0].message({ msg_type: 'result', res_type: 'frc', code: '35001', data: { desc: 'very-secret' } });
    await started;
    expect(JSON.stringify(events)).not.toContain('very-secret');
  });

  it('fails fast on an unexpected disconnect and rejects an unfinished drain', async () => {
    vi.useFakeTimers();
    const { session, sockets, events } = harness();
    const started = session.start();
    sockets[0].open('server-self');
    await started;
    const finished = expect(session.finish()).rejects.toThrow('连接中断');
    sockets[0].drop();
    await finished;
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', recoverable: false }));
  });
});
