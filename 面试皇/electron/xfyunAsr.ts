import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { AudioRole } from '../shared/contracts';
import type { RealtimeAsrEvent, RealtimePcmPacket } from './realtimeAsr';

export interface XfyunAsrConfig {
  sessionId: string;
  appId: string;
  accessKeyId: string;
  accessKeySecret: string;
  language?: string;
  proxyUrl?: string;
  proxyProtocols?: string[];
}

export interface XfyunAsrDependencies {
  socketFactory?: (url: string, protocols?: string[]) => WebSocket;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  now?: () => Date;
  uuid?: () => string;
  monotonicNow?: () => number;
}

interface RoleStream {
  role: AudioRole;
  socket: WebSocket;
  serviceSessionId: string | null;
  ready: boolean;
  endSent: boolean;
  ended: boolean;
  framesSent: number;
  lastSentAt: number;
  firstFrameAt: number | null;
  nextFrameAt: number | null;
  firstPacketMs: number | null;
  timelineOffsetMs: number | null;
  chunks: Buffer[];
  queueBytes: number;
  headOffset: number;
  connectTimer: ReturnType<typeof setTimeout> | null;
  pumpTimer: ReturnType<typeof setTimeout> | null;
  boundaryTimer: ReturnType<typeof setTimeout> | null;
  finalIds: Set<string>;
  lastSpeechEndMs: number;
  silenceSinceMs: number | null;
  pendingBoundaryMs: number | null;
  lastBoundaryMs: number;
  hasFinalSinceBoundary: boolean;
  lastFinalEndMs: number | null;
}

const ENDPOINT = 'wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1';
const FRAME_BYTES = 1280;
const FRAME_MS = 40;
const MIN_FRAME_SPACING_MS = 30;
const SPEECH_RMS_THRESHOLD = 0.01;
const UTTERANCE_SILENCE_MS = 800;
const BOUNDARY_DEBOUNCE_MS = 300;
const MAX_PACKET_BYTES = 32_000;
const MAX_QUEUED_BYTES = 256 * 1024;
const MAX_SOCKET_BUFFER_BYTES = 256 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_DRAIN_MS = 35_000;
const SOCKET_OPEN = 1;
const SOCKET_CLOSED = 3;
const SILENCE = Buffer.alloc(FRAME_BYTES);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return record(value);
  if (value.length > 1024 * 1024) return null;
  try { return record(JSON.parse(value)); } catch { return null; }
}

function nonemptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function timestamp(value: unknown): number | undefined {
  const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof numeric === 'number' && Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

function languageCode(language?: string): string {
  const value = language?.trim().toLowerCase();
  if (!value || ['zh', 'zh-cn', 'cn', 'en', 'auto', 'autodialect'].includes(value)) return 'autodialect';
  if (value === 'autominor') return value;
  throw new Error('讯飞实时语音识别语言设置无效');
}

function validatePacket(packet: RealtimePcmPacket): Buffer {
  if (!packet || (packet.role !== 'self' && packet.role !== 'interviewer') ||
      !Number.isSafeInteger(packet.sequence) || packet.sequence < 0 ||
      packet.sampleRate !== 16000 || !Number.isFinite(packet.startMs) ||
      !Number.isFinite(packet.endMs) || packet.startMs < 0 || packet.endMs <= packet.startMs ||
      typeof packet.bytesBase64 !== 'string' || packet.bytesBase64.length > Math.ceil(MAX_PACKET_BYTES * 4 / 3) + 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(packet.bytesBase64)) {
    throw new Error('讯飞音频包无效：需要 16 kHz PCM16 单声道音频');
  }
  const bytes = Buffer.from(packet.bytesBase64, 'base64');
  if (!bytes.length || bytes.length > MAX_PACKET_BYTES || bytes.length % 2) {
    throw new Error('讯飞音频包无效：需要 16 kHz PCM16 单声道音频');
  }
  return bytes;
}

function hasSpeech(bytes: Buffer): boolean {
  let power = 0;
  for (let offset = 0; offset < bytes.length; offset += 2) {
    const sample = bytes.readInt16LE(offset) / 32768;
    power += sample * sample;
  }
  return Math.sqrt(power / (bytes.length / 2)) >= SPEECH_RMS_THRESHOLD;
}

/** The signed URL must stay inside the adapter: it contains a live credential. */
export function buildXfyunAsrUrl(config: XfyunAsrConfig, now = new Date(), uuid: string = randomUUID()): string {
  const appId = config.appId.trim();
  const accessKeyId = config.accessKeyId.trim();
  const accessKeySecret = config.accessKeySecret.trim();
  if (!appId || !accessKeyId || !accessKeySecret || !config.sessionId.trim()) {
    throw new Error('请先配置讯飞 AppID、APIKey 和 APISecret');
  }
  if (!Number.isFinite(now.getTime())) throw new Error('系统时间无效，无法连接讯飞语音识别');
  const params: Record<string, string> = {
    accessKeyId,
    appId,
    audio_encode: 'pcm_s16le',
    lang: languageCode(config.language),
    samplerate: '16000',
    utc: `${new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 19)}+0800`,
    uuid,
  };
  const base = Object.keys(params).sort().map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`).join('&');
  const signature = createHmac('sha1', accessKeySecret).update(base).digest('base64');
  return `${ENDPOINT}?${base}&signature=${encodeURIComponent(signature)}`;
}

export class XfyunAsrSession {
  private readonly socketFactory: (url: string, protocols?: string[]) => WebSocket;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly now: () => Date;
  private readonly uuid: () => string;
  private readonly monotonicNow: () => number;
  private readonly roles = new Map<AudioRole, RoleStream>();
  private started = false;
  private closed = false;
  private finishing = false;
  private dropped = 0;
  private startPromise: Promise<void> | null = null;
  private resolveStart: (() => void) | null = null;
  private rejectStart: ((error: Error) => void) | null = null;
  private finishPromise: Promise<void> | null = null;
  private resolveFinish: (() => void) | null = null;
  private rejectFinish: ((error: Error) => void) | null = null;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly config: XfyunAsrConfig,
    private readonly onEvent: (event: RealtimeAsrEvent) => void,
    dependencies: XfyunAsrDependencies = {},
  ) {
    if (!config.sessionId.trim() || (!config.proxyUrl &&
      (!config.appId.trim() || !config.accessKeyId.trim() || !config.accessKeySecret.trim()))) {
      throw new Error('请先配置讯飞 AppID、APIKey 和 APISecret');
    }
    languageCode(config.language);
    this.socketFactory = dependencies.socketFactory ?? ((url, protocols) => new WebSocket(url, protocols));
    this.setTimer = dependencies.setTimer ?? setTimeout;
    this.clearTimer = dependencies.clearTimer ?? clearTimeout;
    this.now = dependencies.now ?? (() => new Date());
    this.uuid = dependencies.uuid ?? randomUUID;
    this.monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('讯飞实时语音会话已关闭'));
    if (this.startPromise) return this.startPromise;
    this.started = true;
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    this.onEvent({ type: 'status', status: 'connecting', attempt: 0 });
    this.connectRole('self');
    return this.startPromise;
  }

  isReady(): boolean {
    return !this.closed && !!this.roles.get('self')?.ready;
  }

  sendPacket(packet: RealtimePcmPacket): boolean {
    const bytes = validatePacket(packet);
    if (!this.started || this.closed || this.finishing) return false;
    let stream: RoleStream | null | undefined = this.roles.get(packet.role);
    if (!stream) {
      stream = this.connectRole(packet.role);
      if (!stream) return false;
    }
    if (stream.queueBytes + bytes.length > MAX_QUEUED_BYTES) {
      this.onEvent({ type: 'backpressure', dropped: ++this.dropped });
      return false;
    }
    if (stream.firstPacketMs === null) {
      stream.firstPacketMs = packet.startMs;
      stream.timelineOffsetMs = packet.startMs - stream.framesSent * FRAME_MS;
    }
    stream.chunks.push(bytes);
    stream.queueBytes += bytes.length;
    this.observeAudio(stream, packet, bytes);
    return true;
  }

  finish({ drainMs = DEFAULT_DRAIN_MS }: { drainMs?: number } = {}): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    if (this.closed || !this.started) return Promise.reject(new Error('讯飞实时语音会话未连接'));
    if (!Number.isSafeInteger(drainMs) || drainMs < 0 || drainMs > 60_000) {
      return Promise.reject(new Error('讯飞实时语音收尾等待时间无效'));
    }
    this.finishing = true;
    this.finishPromise = new Promise<void>((resolve, reject) => {
      this.resolveFinish = resolve;
      this.rejectFinish = reject;
    });
    this.finishTimer = this.setTimer(() => {
      const unsent = [...this.roles.values()].some((role) => role.queueBytes || !role.endSent);
      this.fail(unsent ? '讯飞语音发送超时，尾部音频未发完' : '讯飞语音等待最终识别结果超时');
    }, drainMs);
    for (const stream of this.roles.values()) {
      if (stream.ready) this.pump(stream);
    }
    this.maybeCompleteFinish();
    return this.finishPromise;
  }

  close(): void {
    this.terminate(new Error('讯飞实时语音会话已关闭'));
  }

  private connectRole(role: AudioRole): RoleStream | null {
    if (this.closed) return null;
    let socket: WebSocket;
    try {
      socket = this.socketFactory(this.config.proxyUrl ?? buildXfyunAsrUrl(this.config, this.now(), this.uuid()), this.config.proxyProtocols);
    } catch {
      this.fail('讯飞语音连接创建失败，请检查配置和网络');
      return null;
    }
    const stream: RoleStream = {
      role, socket, serviceSessionId: null, ready: false, endSent: false, ended: false,
      framesSent: 0, lastSentAt: 0, firstFrameAt: null, nextFrameAt: null,
      firstPacketMs: null, timelineOffsetMs: null,
      chunks: [], queueBytes: 0, headOffset: 0,
      connectTimer: null, pumpTimer: null, boundaryTimer: null, finalIds: new Set(),
      lastSpeechEndMs: 0, silenceSinceMs: null, pendingBoundaryMs: null,
      lastBoundaryMs: -1, hasFinalSinceBoundary: false, lastFinalEndMs: null,
    };
    this.roles.set(role, stream);
    stream.connectTimer = this.setTimer(() => {
      if (!stream.ready && !this.closed) this.fail('讯飞语音连接或鉴权超时，请检查网络和密钥');
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => { /* The service confirms authentication with action=started. */ };
    socket.onmessage = (event) => {
      if (!this.closed) this.handleMessage(stream, event.data);
    };
    socket.onerror = () => { /* onclose or the connection timeout reports the failure. */ };
    socket.onclose = () => {
      if (this.closed) return;
      if (this.finishing && stream.ended) {
        this.maybeCompleteFinish();
      } else {
        this.fail('讯飞语音连接中断，当前转写可能不完整');
      }
    };
    return stream;
  }

  private handleMessage(stream: RoleStream, raw: unknown): void {
    const message = jsonRecord(raw);
    if (!message) return;
    const payload = jsonRecord(message.data);
    const action = message.action;
    if (action === 'error' || message.msg_type === 'error' || message.res_type === 'frc' && payload?.normal !== true) {
      const code = message.code ?? payload?.code;
      const safeCode = typeof code === 'string' || typeof code === 'number' ? String(code).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) : '';
      this.fail(`讯飞语音服务返回错误${safeCode ? `（代码 ${safeCode}）` : ''}，请检查密钥、额度和网络`);
      return;
    }
    if (action === 'started' || message.msg_type === 'action' &&
        (nonemptyString(payload?.sessionId) || nonemptyString(payload?.sid))) {
      const serviceId = nonemptyString(message.sessionId) ?? nonemptyString(message.sid) ??
        nonemptyString(payload?.sessionId) ?? nonemptyString(payload?.sid) ?? nonemptyString(message.data);
      if (!serviceId) {
        this.fail('讯飞语音握手响应缺少 sessionId');
        return;
      }
      this.markReady(stream, serviceId);
      return;
    }
    const result = message.msg_type === 'result' || action === 'result' ? payload ?? message : null;
    if (!result) return;
    if (!stream.ready) {
      const serviceId = nonemptyString(message.sessionId) ?? nonemptyString(message.sid) ??
        nonemptyString(result.sessionId) ?? nonemptyString(result.sid);
      if (serviceId) this.markReady(stream, serviceId);
    }
    if (result.res_type === 'frc') return;
    if (result.res_type !== undefined && result.res_type !== 'asr') return;
    const data = jsonRecord(result.data) ?? (record(result.cn) || result.ls !== undefined ? result : null);
    if (!data || !stream.ready) return;
    const st = record(record(data.cn)?.st);
    if (st) {
      const content = this.resultText(st);
      const final = st.type === '0' || st.type === 0;
      const interim = st.type === '1' || st.type === 1;
      if ((final || interim) && content) {
        const segment = timestamp(data.seg_id);
        const begin = timestamp(st.bg);
        const end = timestamp(st.ed);
        const id = `${stream.role}:${segment ?? `${begin ?? 'unknown'}:${end ?? 'unknown'}`}`;
        if (!final || !stream.finalIds.has(id)) {
          if (final) stream.finalIds.add(id);
          const offset = stream.timelineOffsetMs ?? 0;
          const startMs = begin === undefined ? undefined : Math.max(0, Math.round(begin + offset));
          const endMs = end === undefined ? undefined : Math.max(startMs ?? 0, Math.round(end + offset));
          if (final) {
            stream.hasFinalSinceBoundary = true;
            if (endMs !== undefined) stream.lastFinalEndMs = Math.max(stream.lastFinalEndMs ?? 0, endMs);
          }
          this.onEvent({
            type: 'result', role: stream.role, content: content.slice(0, 5000), final,
            startMs, endMs, utteranceId: id, ...(final ? { utteranceEnd: false } : {}),
          });
          if (final && stream.pendingBoundaryMs !== null) this.scheduleBoundary(stream);
        }
      }
    }
    if (data.ls === true) {
      stream.ended = true;
      this.maybeCompleteFinish();
    }
  }

  private resultText(st: Record<string, unknown>): string {
    const rt = st.rt;
    if (!Array.isArray(rt)) return '';
    const words: string[] = [];
    for (const item of rt) {
      const ws = record(item)?.ws;
      if (!Array.isArray(ws)) continue;
      for (const word of ws) {
        const cw = record(word)?.cw;
        if (!Array.isArray(cw)) continue;
        const first = record(cw[0]);
        if (typeof first?.w === 'string') words.push(first.w);
      }
    }
    return words.join('').trim();
  }

  private observeAudio(stream: RoleStream, packet: RealtimePcmPacket, bytes: Buffer): void {
    if (hasSpeech(bytes)) {
      stream.lastSpeechEndMs = packet.endMs;
      stream.silenceSinceMs = null;
      stream.pendingBoundaryMs = null;
      if (stream.boundaryTimer) this.clearTimer(stream.boundaryTimer);
      stream.boundaryTimer = null;
      this.onEvent({ type: 'activity', role: stream.role, startMs: packet.startMs });
      return;
    }
    if (stream.lastSpeechEndMs <= stream.lastBoundaryMs) return;
    if (stream.silenceSinceMs === null) stream.silenceSinceMs = packet.startMs;
    if (packet.endMs - stream.silenceSinceMs >= UTTERANCE_SILENCE_MS && stream.pendingBoundaryMs === null) {
      stream.pendingBoundaryMs = stream.lastSpeechEndMs;
      if (stream.hasFinalSinceBoundary) this.scheduleBoundary(stream);
    }
  }

  private scheduleBoundary(stream: RoleStream): void {
    if (stream.boundaryTimer) this.clearTimer(stream.boundaryTimer);
    stream.boundaryTimer = this.setTimer(() => {
      stream.boundaryTimer = null;
      this.emitBoundary(stream);
    }, BOUNDARY_DEBOUNCE_MS);
  }

  private emitBoundary(stream: RoleStream, force = false): void {
    if (!stream.hasFinalSinceBoundary || !force && stream.pendingBoundaryMs === null) return;
    const endMs = Math.max(stream.pendingBoundaryMs ?? stream.lastSpeechEndMs, stream.lastFinalEndMs ?? 0);
    stream.lastBoundaryMs = Math.max(stream.lastBoundaryMs, stream.lastSpeechEndMs);
    stream.pendingBoundaryMs = null;
    stream.hasFinalSinceBoundary = false;
    stream.lastFinalEndMs = null;
    this.onEvent({ type: 'utterance-end', role: stream.role, endMs });
  }

  private markReady(stream: RoleStream, serviceSessionId: string): void {
    if (stream.ready) return;
    stream.serviceSessionId = serviceSessionId;
    stream.ready = true;
    if (stream.connectTimer) this.clearTimer(stream.connectTimer);
    stream.connectTimer = null;
    if (stream.role === 'self') {
      this.onEvent({ type: 'status', status: 'ready', attempt: 0 });
      this.resolveStart?.();
      this.resolveStart = null;
      this.rejectStart = null;
    }
    this.pump(stream);
  }

  private consumeFrame(stream: RoleStream): Buffer {
    const frame = Buffer.alloc(FRAME_BYTES);
    let written = 0;
    while (written < FRAME_BYTES && stream.chunks.length) {
      const head = stream.chunks[0];
      const amount = Math.min(FRAME_BYTES - written, head.length - stream.headOffset);
      head.copy(frame, written, stream.headOffset, stream.headOffset + amount);
      written += amount;
      stream.headOffset += amount;
      stream.queueBytes -= amount;
      if (stream.headOffset === head.length) {
        stream.chunks.shift();
        stream.headOffset = 0;
      }
    }
    return frame;
  }

  private pump(stream: RoleStream): void {
    if (this.closed || !stream.ready || stream.endSent || stream.pumpTimer) return;
    const socket = stream.socket;
    if (socket.readyState !== SOCKET_OPEN) return;
    const now = this.monotonicNow();
    if (stream.nextFrameAt !== null && now < stream.nextFrameAt) {
      this.schedulePump(stream, stream.nextFrameAt - now);
      return;
    }
    if (socket.bufferedAmount > MAX_SOCKET_BUFFER_BYTES) {
      this.schedulePump(stream, FRAME_MS);
      return;
    }
    if (this.finishing && stream.queueBytes === 0) {
      try {
        socket.send(JSON.stringify({ end: true, sessionId: stream.serviceSessionId }));
        stream.endSent = true;
      } catch {
        this.fail('讯飞语音结束标志发送失败，尾部转写可能不完整');
      }
      return;
    }
    // Capture delivers 100 ms packets. Hold a short tail for the next packet instead of
    // inserting silence between two pieces of one continuous utterance.
    if (!this.finishing && stream.firstPacketMs !== null && stream.queueBytes < FRAME_BYTES &&
        now - stream.lastSentAt < 10_000) {
      this.schedulePump(stream, FRAME_MS);
      return;
    }
    const frame = stream.queueBytes >= FRAME_BYTES || this.finishing && stream.queueBytes > 0
      ? this.consumeFrame(stream) : SILENCE;
    try {
      socket.send(frame);
      stream.framesSent++;
      stream.lastSentAt = now;
    } catch {
      this.fail('讯飞语音音频发送失败，转写可能不完整');
      return;
    }
    if (stream.firstFrameAt === null) stream.firstFrameAt = now;
    const nominalNext = stream.firstFrameAt + stream.framesSent * FRAME_MS;
    // A delayed callback may shorten one interval to recover timing, but a missed
    // whole frame rebases the clock so queued audio is never sent in a burst.
    stream.nextFrameAt = nominalNext <= now ? now + FRAME_MS : Math.max(nominalNext, now + MIN_FRAME_SPACING_MS);
    if (nominalNext <= now) stream.firstFrameAt = stream.nextFrameAt - stream.framesSent * FRAME_MS;
    this.schedulePump(stream, stream.nextFrameAt - now);
  }

  private schedulePump(stream: RoleStream, delayMs: number): void {
    if (stream.pumpTimer) return;
    stream.pumpTimer = this.setTimer(() => {
      stream.pumpTimer = null;
      this.pump(stream);
    }, Math.max(1, Math.ceil(delayMs)));
  }

  private maybeCompleteFinish(): void {
    if (!this.finishing || ![...this.roles.values()].every((stream) => stream.endSent && stream.ended)) return;
    for (const stream of this.roles.values()) this.emitBoundary(stream, true);
    this.resolveFinish?.();
    this.resolveFinish = null;
    this.rejectFinish = null;
    this.terminate();
  }

  private fail(message: string): void {
    if (this.closed) return;
    const error = new Error(message);
    this.onEvent({ type: 'error', message, recoverable: false });
    this.terminate(error);
  }

  private terminate(error = new Error('讯飞实时语音会话已关闭')): void {
    if (this.closed) return;
    this.closed = true;
    if (this.finishTimer) this.clearTimer(this.finishTimer);
    this.finishTimer = null;
    this.rejectStart?.(error);
    this.resolveStart = null;
    this.rejectStart = null;
    this.rejectFinish?.(error);
    this.resolveFinish = null;
    this.rejectFinish = null;
    for (const stream of this.roles.values()) {
      if (stream.connectTimer) this.clearTimer(stream.connectTimer);
      if (stream.pumpTimer) this.clearTimer(stream.pumpTimer);
      if (stream.boundaryTimer) this.clearTimer(stream.boundaryTimer);
      stream.socket.onopen = null;
      stream.socket.onmessage = null;
      stream.socket.onerror = null;
      stream.socket.onclose = null;
      if (stream.socket.readyState !== SOCKET_CLOSED) {
        try { stream.socket.close(1000, 'session ended'); } catch { /* Already closing. */ }
      }
    }
    this.roles.clear();
    this.onEvent({ type: 'status', status: 'closed', attempt: 0 });
  }
}

export function createXfyunAsrSession(
  config: XfyunAsrConfig,
  onEvent: (event: RealtimeAsrEvent) => void,
  dependencies?: XfyunAsrDependencies,
): XfyunAsrSession {
  return new XfyunAsrSession(config, onEvent, dependencies);
}
