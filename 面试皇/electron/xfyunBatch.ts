import { randomUUID } from 'node:crypto';
import type { AudioRole } from '../shared/contracts';
import { createXfyunAsrSession, type XfyunAsrConfig } from './xfyunAsr';

const TARGET_RATE = 16_000;
const PACKET_SAMPLES = 1_600;
const MAX_WAV_BYTES = 25 * 1024 * 1024;
const roleQueues = new Map<AudioRole, Promise<void>>();

export function wavToXfyunPcm(wavBase64: string): Buffer {
  const encoded = wavBase64.replace(/^data:[^,]+,/, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('语音片段不是有效的 Base64 音频');
  }
  const wav = Buffer.from(encoded, 'base64');
  if (wav.length < 44 || wav.length > MAX_WAV_BYTES || wav.toString('ascii', 0, 4) !== 'RIFF' ||
      wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('语音片段必须是有效的 WAV 文件，且不超过 25 MB');
  }
  let format: { sampleRate: number; blockAlign: number } | null = null;
  let audio: Buffer | null = null;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const kind = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (size > wav.length - start) throw new Error('WAV 音频数据不完整');
    if (kind === 'fmt ' && size >= 16) {
      const encoding = wav.readUInt16LE(start);
      const channels = wav.readUInt16LE(start + 2);
      const sampleRate = wav.readUInt32LE(start + 4);
      const blockAlign = wav.readUInt16LE(start + 12);
      const bits = wav.readUInt16LE(start + 14);
      if (encoding !== 1 || channels !== 1 || bits !== 16 || blockAlign !== 2 ||
          sampleRate < 8_000 || sampleRate > 96_000) {
        throw new Error('讯飞识别需要单声道 16-bit PCM WAV 音频');
      }
      format = { sampleRate, blockAlign };
    } else if (kind === 'data') {
      audio = wav.subarray(start, start + size);
    }
    offset = start + size + (size & 1);
  }
  if (!format || !audio || audio.length < format.blockAlign || audio.length % format.blockAlign) {
    throw new Error('WAV 文件缺少有效的音频数据');
  }
  if (format.sampleRate === TARGET_RATE) return Buffer.from(audio);

  const inputSamples = audio.length / format.blockAlign;
  const outputSamples = Math.floor(inputSamples * TARGET_RATE / format.sampleRate);
  if (!outputSamples) throw new Error('语音片段过短，无法识别');
  const output = Buffer.alloc(outputSamples * 2);
  const ratio = format.sampleRate / TARGET_RATE;
  for (let index = 0; index < outputSamples; index++) {
    const from = index * ratio;
    const to = Math.min(inputSamples, (index + 1) * ratio);
    let sum = 0;
    for (let source = Math.floor(from); source < Math.ceil(to); source++) {
      const weight = Math.min(to, source + 1) - Math.max(from, source);
      if (weight > 0) sum += audio.readInt16LE(source * 2) * weight;
    }
    output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / (to - from)))), index * 2);
  }
  return output;
}

async function runTranscription(
  wavBase64: string,
  credentials: Pick<XfyunAsrConfig, 'appId' | 'accessKeyId' | 'accessKeySecret' | 'language' | 'proxyUrl' | 'proxyProtocols'>,
): Promise<{ text: string }> {
  const pcm = wavToXfyunPcm(wavBase64);
  const finalSegments = new Map<string, string>();
  const client = createXfyunAsrSession({ ...credentials, sessionId: randomUUID() }, (event) => {
    if (event.type === 'result' && event.final && event.role === 'self') {
      finalSegments.set(event.utteranceId ?? String(event.startMs ?? finalSegments.size), event.content);
    }
  });
  try {
    await client.start();
    let sequence = 0;
    for (let offset = 0; offset < pcm.length; offset += PACKET_SAMPLES * 2) {
      const bytes = pcm.subarray(offset, Math.min(pcm.length, offset + PACKET_SAMPLES * 2));
      const startMs = offset / 2 / TARGET_RATE * 1000;
      const endMs = (offset + bytes.length) / 2 / TARGET_RATE * 1000;
      if (!client.sendPacket({ role: 'self', sequence: sequence++, startMs, endMs,
        sampleRate: TARGET_RATE, bytesBase64: bytes.toString('base64') })) {
        throw new Error('讯飞语音识别发送音频失败');
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    await client.finish();
    return { text: [...finalSegments.values()].join(' ').trim() };
  } finally {
    client.close();
  }
}

export function transcribeXfyunWav(
  wavBase64: string,
  credentials: Pick<XfyunAsrConfig, 'appId' | 'accessKeyId' | 'accessKeySecret' | 'language' | 'proxyUrl' | 'proxyProtocols'>,
  role: AudioRole,
): Promise<{ text: string }> {
  const previous = roleQueues.get(role) ?? Promise.resolve();
  const current = previous.then(() => runTranscription(wavBase64, credentials));
  const settled = current.then(() => undefined, () => undefined);
  roleQueues.set(role, settled);
  void settled.then(() => {
    if (roleQueues.get(role) === settled) roleQueues.delete(role);
  });
  return current;
}
