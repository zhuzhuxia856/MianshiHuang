import { afterEach, describe, expect, it, vi } from 'vitest';
import { transcribeXfyunWav, wavToXfyunPcm } from './xfyunBatch';

function pcmWav(sampleRate: number, seconds: number, channels = 1): string {
  const sampleCount = Math.round(sampleRate * seconds);
  const audioBytes = sampleCount * channels * 2;
  const wav = Buffer.alloc(44 + audioBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(audioBytes, 40);
  for (let index = 0; index < sampleCount * channels; index++) {
    wav.writeInt16LE(1000, 44 + index * 2);
  }
  return wav.toString('base64');
}

describe('iFlytek batch WAV conversion', () => {
  it('resamples the microphone 48 kHz WAV to 16 kHz PCM', () => {
    const pcm = wavToXfyunPcm(pcmWav(48_000, 1));
    expect(pcm.length).toBe(32_000);
    expect(pcm.readInt16LE(0)).toBe(1000);
    expect(pcm.readInt16LE(pcm.length - 2)).toBe(1000);
  });

  it('accepts 16 kHz WAV directly and rejects stereo audio', () => {
    expect(wavToXfyunPcm(pcmWav(16_000, 1)).length).toBe(32_000);
    expect(() => wavToXfyunPcm(pcmWav(48_000, 1, 2))).toThrow('单声道');
  });

  it('rejects malformed or incomplete WAV audio', () => {
    expect(() => wavToXfyunPcm('not base64')).toThrow('Base64');
    const truncated = Buffer.from(pcmWav(16_000, 1), 'base64').subarray(0, 100);
    expect(() => wavToXfyunPcm(truncated.toString('base64'))).toThrow('不完整');
  });
});

afterEach(() => vi.unstubAllGlobals());

it('uses the native streaming service to transcribe a saved WAV chunk', async () => {
  const sent: (string | Buffer)[] = [];
  class FakeSocket {
    readyState = 0;
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: JSON.stringify({ msg_type: 'action', data: { sessionId: 'service-test' } }) });
      }, 0);
    }

    send(data: string | Buffer) {
      sent.push(data);
      if (typeof data === 'string' && JSON.parse(data).end) {
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ msg_type: 'result', res_type: 'asr', data: {
          seg_id: 1, cn: { st: { type: '0', bg: 0, ed: 100,
            rt: [{ ws: [{ cw: [{ w: '测试成功' }] }] }] } }, ls: true,
        } }) }), 0);
      }
    }

    close() { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', FakeSocket);
  const response = await transcribeXfyunWav(pcmWav(48_000, 0.1), {
    appId: 'app', accessKeyId: 'key', accessKeySecret: 'secret', language: 'zh',
  }, 'self');
  expect(response).toEqual({ text: '测试成功' });
  expect(sent.some((item) => Buffer.isBuffer(item) && item.length === 1280)).toBe(true);
  expect(sent.some((item) => typeof item === 'string' && JSON.parse(item).sessionId === 'service-test')).toBe(true);
});
