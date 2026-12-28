import type { AudioRole } from '../shared/contracts';

export interface RealtimePcmPacket {
  role: AudioRole;
  sequence: number;
  startMs: number;
  endMs: number;
  sampleRate: 16000;
  bytesBase64: string;
}

export interface RealtimeAsrConfig {
  url: string;
  sessionId: string;
  model: string;
  language?: string;
  baseUrl?: string;
  apiKey?: string | null;
  maxBufferedBytes?: number;
  maxReconnectAttempts?: number;
}

export type RealtimeAsrEvent =
  | { type: 'status'; status: 'connecting' | 'ready' | 'reconnecting' | 'closed'; attempt: number }
  | { type: 'result'; role: AudioRole; content: string; final: boolean; startMs?: number; endMs?: number; utteranceId?: string; utteranceEnd?: boolean }
  | { type: 'activity'; role: AudioRole; startMs: number }
  | { type: 'utterance-end'; role: AudioRole; endMs: number }
  | { type: 'encoder-reset'; role: AudioRole }
  | { type: 'backpressure'; dropped: number }
  | { type: 'error'; message: string; recoverable: boolean };

export interface RealtimeAsrDependencies {
  socketFactory?: (url: string) => WebSocket;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

const MAX_PACKET_BYTES = 32_000;
const DEFAULT_BUFFER_LIMIT = 512 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 10_000;
const SOCKET_OPEN = 1;
const SOCKET_CLOSED = 3;

function isLocalHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

export function validateRealtimeAsrUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('实时语音网关地址无效');
  }
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && isLocalHost(url.hostname))) {
    throw new Error('远程实时语音网关必须使用 WSS');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('实时语音网关地址不能包含凭证或查询参数');
  }
  return url.toString();
}

function validRole(value: unknown): value is AudioRole {
  return value === 'interviewer' || value === 'self';
}

function optionalTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function validPacket(packet: RealtimePcmPacket): boolean {
  if (!packet || typeof packet !== 'object' || !validRole(packet.role) ||
      !Number.isSafeInteger(packet.sequence) || packet.sequence < 0 ||
      packet.sampleRate !== 16000 || !Number.isFinite(packet.startMs) ||
      !Number.isFinite(packet.endMs) || packet.startMs < 0 || packet.endMs <= packet.startMs ||
      typeof packet.bytesBase64 !== 'string' || packet.bytesBase64.length > Math.ceil(MAX_PACKET_BYTES * 4 / 3) + 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(packet.bytesBase64)) {
    return false;
  }
  const bytes = Buffer.from(packet.bytesBase64, 'base64');
  return bytes.length > 0 && bytes.length <= MAX_PACKET_BYTES && bytes.length % 2 === 0;
}

function safeGatewayMessage(value: unknown, key: string | null): string {
  const raw = typeof value === 'string' ? value : '实时语音网关返回错误';
  return (key ? raw.replaceAll(key, '[密钥已隐藏]') : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export class RealtimeAsrSession {
  private readonly url: string;
  private readonly key: string | null;
  private readonly socketFactory: (url: string) => WebSocket;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private socket: WebSocket | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private closed = false;
  private ready = false;
  private everReady = false;
  private finishing = false;
  private endSent = false;
  private generation = 0;
  private reconnectAttempts = 0;
  private dropped = 0;
  private queue: RealtimePcmPacket[] = [];
  private queuedBytes = 0;
  private startPromise: Promise<void> | null = null;
  private resolveStart: (() => void) | null = null;
  private rejectStart: ((error: Error) => void) | null = null;
  private finishPromise: Promise<void> | null = null;
  private resolveFinish: (() => void) | null = null;
  private rejectFinish: ((error: Error) => void) | null = null;

  constructor(
    private readonly config: RealtimeAsrConfig,
    private readonly onEvent: (event: RealtimeAsrEvent) => void,
    dependencies: RealtimeAsrDependencies = {},
  ) {
    this.url = validateRealtimeAsrUrl(config.url);
    this.key = config.apiKey?.trim() || null;
    if (!config.sessionId.trim() || !config.model.trim()) throw new Error('实时语音会话和模型不能为空');
    if (!this.key && !isLocalHost(new URL(this.url).hostname)) {
      throw new Error('请先设置实时语音网关 API 密钥');
    }
    if (config.maxBufferedBytes !== undefined && (!Number.isSafeInteger(config.maxBufferedBytes) || config.maxBufferedBytes < 64 * 1024)) {
      throw new Error('实时语音缓冲上限无效');
    }
    if (config.maxReconnectAttempts !== undefined && (!Number.isSafeInteger(config.maxReconnectAttempts) || config.maxReconnectAttempts < 0)) {
      throw new Error('实时语音重连次数无效');
    }
    this.socketFactory = dependencies.socketFactory ?? ((url) => new WebSocket(url));
    this.setTimer = dependencies.setTimer ?? setTimeout;
    this.clearTimer = dependencies.clearTimer ?? clearTimeout;
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('实时语音会话已关闭'));
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    this.started = true;
    this.connect();
    return this.startPromise;
  }

  isReady(): boolean {
    return this.ready;
  }

  sendPacket(packet: RealtimePcmPacket): boolean {
    if (!validPacket(packet)) throw new Error('实时语音音频包无效：需要 16 kHz PCM16 单声道音频');
    if (!this.started || this.closed || this.finishing) return false;
    const limit = this.config.maxBufferedBytes ?? DEFAULT_BUFFER_LIMIT;
    if (this.queuedBytes + packet.bytesBase64.length > limit) {
      this.onEvent({ type: 'backpressure', dropped: ++this.dropped });
      return false;
    }
    this.queue.push(packet);
    this.queuedBytes += packet.bytesBase64.length;
    this.flushQueue();
    return true;
  }

  finish({ drainMs = 35_000 }: { drainMs?: number } = {}): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    if (this.closed) return Promise.reject(new Error('实时语音会话已关闭，无法完成收尾'));
    if (!Number.isSafeInteger(drainMs) || drainMs < 0 || drainMs > 60_000) {
      return Promise.reject(new Error('实时语音收尾等待时间无效'));
    }
    if (!this.ready) {
      this.close();
      return Promise.reject(new Error('实时语音网关未连接，尾部音频未发送'));
    }
    this.finishing = true;
    this.finishPromise = new Promise<void>((resolve, reject) => {
      this.resolveFinish = resolve;
      this.rejectFinish = reject;
    });
    this.finishTimer = this.setTimer(() => {
      this.completeFinish(this.queue.length || !this.endSent
        ? new Error('实时语音网关发送超时，尾部音频未发送')
        : new Error('实时语音网关等待最终识别超时，末尾转写可能不完整'));
    }, drainMs);
    this.flushQueue();
    return this.finishPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.clearPendingTimers();
    this.rejectStart?.(new Error('实时语音会话已关闭'));
    this.resolveStart = null;
    this.rejectStart = null;
    this.rejectFinish?.(new Error('实时语音收尾已取消'));
    this.resolveFinish = null;
    this.rejectFinish = null;
    this.queue = [];
    this.queuedBytes = 0;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      this.detach(socket);
      if (socket.readyState !== SOCKET_CLOSED) {
        try { socket.close(1000, 'session ended'); } catch { /* Socket is already closing. */ }
      }
    }
    this.onEvent({ type: 'status', status: 'closed', attempt: this.reconnectAttempts });
  }

  private connect(): void {
    if (this.closed) return;
    this.ready = false;
    this.generation++;
    if (!this.reconnectAttempts) {
      this.onEvent({ type: 'status', status: 'connecting', attempt: 0 });
    }
    let socket: WebSocket;
    try {
      socket = this.socketFactory(this.url);
    } catch {
      this.connectionFailed();
      return;
    }
    this.socket = socket;
    this.connectTimer = this.setTimer(() => {
      if (this.socket === socket && !this.ready) this.disconnect(socket, 1006);
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (this.socket !== socket || this.closed) return;
      try {
        socket.send(JSON.stringify({
          type: 'session.start',
          version: 1,
          sessionId: this.config.sessionId,
          streamGeneration: this.generation,
          auth: this.key ? { type: 'bearer', token: this.key } : undefined,
          config: {
            model: this.config.model.trim(),
            language: this.config.language?.trim() || undefined,
            baseUrl: this.config.baseUrl?.trim() || undefined,
            audio: { codec: 'pcm16le', sampleRate: 16000, channels: 1 },
            roles: ['interviewer', 'self'],
          },
        }));
      } catch {
        this.disconnect(socket, 1006);
      }
    };
    socket.onmessage = (event) => {
      if (this.socket === socket && !this.closed) this.handleMessage(event.data);
    };
    socket.onerror = () => {
      // Browsers and Electron often follow this with onclose; the timeout handles missing close events.
    };
    socket.onclose = (event) => {
      if (this.socket === socket) this.disconnect(socket, event.code);
    };
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== 'string' || data.length > 1024 * 1024) return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.sessionId !== undefined && message.sessionId !== this.config.sessionId) return;
    if (message.streamGeneration !== undefined && message.streamGeneration !== this.generation) return;
    if (message.type === 'session.ready') {
      if (!this.ready) {
        this.ready = true;
        this.everReady = true;
        this.reconnectAttempts = 0;
        this.clearConnectTimer();
        this.onEvent({ type: 'status', status: 'ready', attempt: 0 });
        this.resolveStart?.();
        this.resolveStart = null;
        this.rejectStart = null;
        this.flushQueue();
      }
      return;
    }
    if (message.type === 'asr.result' && this.ready && validRole(message.role) &&
        typeof message.content === 'string' && typeof message.final === 'boolean') {
      const content = message.content.trim().slice(0, 5000);
      if (message.final && !content) return;
      this.onEvent({
        type: 'result', role: message.role, content, final: message.final,
        startMs: optionalTimestamp(message.startMs), endMs: optionalTimestamp(message.endMs),
        utteranceId: typeof message.utteranceId === 'string' ? message.utteranceId.slice(0, 128) : undefined,
        ...(typeof message.utteranceEnd === 'boolean' ? { utteranceEnd: message.utteranceEnd } : {}),
      });
      return;
    }
    if (message.type === 'asr.activity' && this.ready && validRole(message.role) && optionalTimestamp(message.startMs) !== undefined) {
      this.onEvent({ type: 'activity', role: message.role, startMs: message.startMs as number });
      return;
    }
    if (message.type === 'asr.utterance.end' && this.ready && validRole(message.role) && optionalTimestamp(message.endMs) !== undefined) {
      this.onEvent({ type: 'utterance-end', role: message.role, endMs: message.endMs as number });
      return;
    }
    if (message.type === 'asr.encoder.reset' && validRole(message.role)) {
      this.onEvent({ type: 'encoder-reset', role: message.role });
      return;
    }
    if (message.type === 'session.ended' && this.finishing) {
      this.completeFinish();
      return;
    }
    if (message.type === 'session.error') {
      const messageText = safeGatewayMessage(message.message, this.key);
      this.rejectStart?.(new Error(messageText));
      this.resolveStart = null;
      this.rejectStart = null;
      this.onEvent({ type: 'error', message: messageText, recoverable: false });
      this.close();
    }
  }

  private disconnect(socket: WebSocket, code: number): void {
    if (this.socket !== socket || this.closed) return;
    this.ready = false;
    this.socket = null;
    this.clearConnectTimer();
    this.detach(socket);
    if (socket.readyState !== SOCKET_CLOSED) {
      try { socket.close(1000, 'reconnect'); } catch { /* Socket is already closing. */ }
    }
    if (code === 1008 || code === 4001 || code === 4003) {
      const message = '实时语音网关认证或权限失败，请检查地址和 API 密钥';
      this.rejectStart?.(new Error(message));
      this.resolveStart = null;
      this.rejectStart = null;
      this.onEvent({ type: 'error', message, recoverable: false });
      this.close();
      return;
    }
    if (this.finishing) {
      const error = new Error('实时语音网关在收尾时断开，末尾转写可能不完整');
      this.onEvent({ type: 'error', message: error.message, recoverable: false });
      this.completeFinish(error);
      return;
    }
    this.connectionFailed();
  }

  private connectionFailed(): void {
    if (!this.everReady) {
      const error = new Error('实时语音网关连接或握手失败，请检查地址、网络和服务是否支持实时协议');
      this.rejectStart?.(error);
      this.rejectStart = null;
      this.resolveStart = null;
      this.onEvent({ type: 'error', message: error.message, recoverable: false });
      this.close();
      return;
    }
    this.scheduleReconnect();
  }

  private flushQueue(): void {
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== SOCKET_OPEN || this.closed) return;
    const limit = this.config.maxBufferedBytes ?? DEFAULT_BUFFER_LIMIT;
    while (this.queue.length) {
      const packet = this.queue[0];
      const body = JSON.stringify({
        type: 'audio.packet',
        sessionId: this.config.sessionId,
        role: packet.role,
        sequence: packet.sequence,
        startMs: packet.startMs,
        endMs: packet.endMs,
        codec: 'pcm16le',
        sampleRate: 16000,
        channels: 1,
        streamGeneration: this.generation,
        bytesBase64: packet.bytesBase64,
      });
      if (socket.bufferedAmount + body.length > limit) {
        if (!this.flushTimer) {
          this.flushTimer = this.setTimer(() => {
            this.flushTimer = null;
            this.flushQueue();
          }, 50);
        }
        return;
      }
      try {
        socket.send(body);
      } catch {
        this.disconnect(socket, 1006);
        return;
      }
      this.queue.shift();
      this.queuedBytes -= packet.bytesBase64.length;
    }
    this.maybeSendEnd(socket);
  }

  private maybeSendEnd(socket: WebSocket): void {
    if (!this.finishing || this.endSent || this.queue.length || !this.ready) return;
    try {
      socket.send(JSON.stringify({
        type: 'session.end',
        sessionId: this.config.sessionId,
        streamGeneration: this.generation,
      }));
      this.endSent = true;
    } catch {
      this.disconnect(socket, 1006);
    }
  }

  private completeFinish(error?: Error): void {
    if (this.finishTimer) this.clearTimer(this.finishTimer);
    this.finishTimer = null;
    if (error) this.rejectFinish?.(error);
    else this.resolveFinish?.();
    this.resolveFinish = null;
    this.rejectFinish = null;
    this.close();
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    if (this.reconnectAttempts >= (this.config.maxReconnectAttempts ?? 5)) {
      this.onEvent({ type: 'error', message: '实时语音网关连接中断，重试次数已用尽', recoverable: false });
      this.close();
      return;
    }
    this.reconnectAttempts++;
    const delay = Math.min(500 * 2 ** (this.reconnectAttempts - 1), MAX_RECONNECT_DELAY_MS);
    this.onEvent({ type: 'status', status: 'reconnecting', attempt: this.reconnectAttempts });
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) this.clearTimer(this.connectTimer);
    this.connectTimer = null;
  }

  private clearPendingTimers(): void {
    this.clearConnectTimer();
    if (this.reconnectTimer) this.clearTimer(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.flushTimer) this.clearTimer(this.flushTimer);
    this.flushTimer = null;
    if (this.finishTimer) this.clearTimer(this.finishTimer);
    this.finishTimer = null;
  }

  private detach(socket: WebSocket): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
  }
}

export function createRealtimeAsrSession(
  config: RealtimeAsrConfig,
  onEvent: (event: RealtimeAsrEvent) => void,
  dependencies?: RealtimeAsrDependencies,
): RealtimeAsrSession {
  return new RealtimeAsrSession(config, onEvent, dependencies);
}
