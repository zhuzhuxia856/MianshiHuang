import { randomUUID } from 'node:crypto';
import { transcriptionEndpoint, type AsrProvider } from './transcribe';
import type { LocalWebSocket } from './websocket';

type AudioRole = 'interviewer' | 'self';
type Message = Record<string, unknown>;

interface Utterance {
  id: string;
  chunks: Buffer[];
  startMs: number;
  endMs: number;
  silenceMs: number;
  lastPartialMs: number;
}

interface RoleState {
  sequence: number;
  lastEndMs: number;
  utterance: Utterance | null;
  speechActive: boolean;
  tailSilenceMs: number;
  partialController: AbortController | null;
  finalRunning: boolean;
  finalQueue: FinalTask[];
  idleWaiters: Array<() => void>;
}

type FinalTask =
  | { type: 'result'; pcm: Buffer; startMs: number; endMs: number; utteranceId: string; utteranceEnd: boolean }
  | { type: 'end'; endMs: number };

interface Config {
  sessionId: string;
  generation: number;
  model: string;
  language?: string;
  baseUrl?: string;
  apiKey: string | null;
}

const PCM_PACKET_BYTES = 3200;
const MAX_UTTERANCE_MS = 15_000;
const PARTIAL_AFTER_MS = 2200;
const PARTIAL_INTERVAL_MS = 2500;
const SILENCE_FINAL_MS = 800;
const VOICE_RMS = 180;
const MAX_QUEUED_FINALS = 2;
const PROVIDER_TIMEOUT_MS = 16_000;

function record(value: unknown): Message | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Message : null;
}

function finiteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function voicePresent(pcm: Buffer): boolean {
  let sum = 0;
  for (let index = 0; index < pcm.length; index += 2) {
    const sample = pcm.readInt16LE(index);
    sum += sample * sample;
  }
  return Math.sqrt(sum / (pcm.length / 2)) >= VOICE_RMS;
}

function parseStart(message: Message): Config {
  const config = record(message.config);
  const audio = record(config?.audio);
  const auth = record(message.auth);
  if (message.version !== 1 || typeof message.sessionId !== 'string' ||
      !message.sessionId.trim() || message.sessionId.length > 128 ||
      !Number.isSafeInteger(message.streamGeneration) || Number(message.streamGeneration) < 1 ||
      !config || typeof config.model !== 'string' || !config.model.trim() ||
      config.model.length > 100 || (config.language !== undefined &&
      (typeof config.language !== 'string' || config.language.length > 20)) ||
      (config.baseUrl !== undefined && (typeof config.baseUrl !== 'string' ||
      config.baseUrl.length > 500)) ||
      !audio || audio.codec !== 'pcm16le' || audio.sampleRate !== 16000 ||
      audio.channels !== 1 || !Array.isArray(config.roles) ||
      config.roles.length !== 2 || !config.roles.includes('interviewer') ||
      !config.roles.includes('self') || (auth !== null && auth !== undefined &&
      (auth.type !== 'bearer' || typeof auth.token !== 'string' || auth.token.length > 4096))) {
    throw new Error('Invalid session.start configuration');
  }
  const baseUrl = typeof config.baseUrl === 'string' && config.baseUrl.trim()
    ? config.baseUrl.trim() : undefined;
  const endpoint = transcriptionEndpoint(baseUrl);
  const apiKey = typeof auth?.token === 'string' ? auth.token.trim() : null;
  if (!apiKey && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname)) {
    throw new Error('An ASR API key is required for a remote provider');
  }
  return {
    sessionId: message.sessionId,
    generation: Number(message.streamGeneration),
    model: config.model.trim(),
    language: typeof config.language === 'string' ? config.language.trim() || undefined : undefined,
    baseUrl,
    apiKey,
  };
}

export class GatewaySession {
  private config: Config | null = null;
  private readonly controller = new AbortController();
  private readonly roles: Record<AudioRole, RoleState> = {
    interviewer: { sequence: -1, lastEndMs: -1, utterance: null, speechActive: false, tailSilenceMs: 0,
      partialController: null, finalRunning: false, finalQueue: [], idleWaiters: [] },
    self: { sequence: -1, lastEndMs: -1, utterance: null, speechActive: false, tailSilenceMs: 0,
      partialController: null, finalRunning: false, finalQueue: [], idleWaiters: [] },
  };
  private closed = false;
  private ending = false;
  private handshakeTimer: ReturnType<typeof setTimeout>;

  constructor(private readonly socket: LocalWebSocket, private readonly provider: AsrProvider) {
    socket.onText = text => this.handle(text);
    socket.onClose = () => this.close();
    this.handshakeTimer = setTimeout(() => this.fail('session.start timed out'), 10_000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.handshakeTimer);
    this.controller.abort();
    for (const role of Object.values(this.roles)) {
      role.utterance = null;
      role.partialController?.abort();
      role.finalQueue = [];
      for (const resolve of role.idleWaiters.splice(0)) resolve();
    }
  }

  private send(message: Message): void {
    if (this.closed) return;
    if (this.socket.bufferedBytes > 512 * 1024) {
      this.socket.close(1013, 'ASR client is too slow');
      this.close();
      return;
    }
    this.socket.send({
      ...message,
      sessionId: this.config?.sessionId,
      streamGeneration: this.config?.generation,
    });
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    const raw = error instanceof Error ? error.message : String(error);
    const key = this.config?.apiKey;
    const safe = (key ? raw.replaceAll(key, '[redacted]') : raw)
      .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
    this.send({ type: 'session.error', message: safe });
    this.socket.close(1011, 'ASR gateway error');
    this.close();
  }

  private handle(text: string): void {
    if (this.closed || text.length > 64 * 1024) return this.fail('Message too large');
    let message: Message | null;
    try {
      message = record(JSON.parse(text));
    } catch {
      return this.fail('Invalid JSON');
    }
    if (!message) return this.fail('Invalid message');
    if (!this.config) {
      if (message.type !== 'session.start') return this.fail('Expected session.start');
      try {
        this.config = parseStart(message);
      } catch (error) {
        return this.fail(error);
      }
      clearTimeout(this.handshakeTimer);
      this.send({ type: 'session.ready' });
      return;
    }
    if (message.sessionId !== this.config.sessionId ||
        message.streamGeneration !== this.config.generation) return this.fail('Session identity mismatch');
    if (message.type === 'audio.packet' && !this.ending) {
      this.packet(message);
    } else if (message.type === 'session.end' && !this.ending) {
      void this.end();
    } else {
      this.fail('Unexpected message');
    }
  }

  private packet(message: Message): void {
    const role = message.role;
    if (role !== 'interviewer' && role !== 'self') return this.fail('Invalid audio role');
    const state = this.roles[role];
    if (!Number.isSafeInteger(message.sequence) || Number(message.sequence) <= state.sequence ||
        message.codec !== 'pcm16le' || message.sampleRate !== 16000 || message.channels !== 1 ||
        !finiteTime(message.startMs) || !finiteTime(message.endMs) ||
        message.startMs < state.lastEndMs - 1 ||
        Math.abs(message.endMs - message.startMs - 100) > 1 ||
        typeof message.bytesBase64 !== 'string' ||
        message.bytesBase64.length !== Math.ceil(PCM_PACKET_BYTES / 3) * 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(message.bytesBase64)) {
      return this.fail('Invalid audio.packet');
    }
    const pcm = Buffer.from(message.bytesBase64, 'base64');
    if (pcm.length !== PCM_PACKET_BYTES) return this.fail('Invalid PCM packet size');
    state.sequence = Number(message.sequence);
    state.lastEndMs = message.endMs;
    const voice = voicePresent(pcm);
    let utterance = state.utterance;
    if (!utterance) {
      if (!voice) {
        if (state.speechActive) {
          state.tailSilenceMs += message.endMs - message.startMs;
          if (state.tailSilenceMs >= SILENCE_FINAL_MS) {
            state.speechActive = false;
            state.tailSilenceMs = 0;
            this.enqueueEnd(role, state, message.endMs);
          }
        }
        return;
      }
      state.tailSilenceMs = 0;
      if (!state.speechActive) {
        state.speechActive = true;
        this.send({ type: 'asr.activity', role, startMs: message.startMs });
      }
      utterance = {
        id: randomUUID(), chunks: [], startMs: message.startMs, endMs: message.endMs,
        silenceMs: 0, lastPartialMs: message.startMs,
      };
      state.utterance = utterance;
    }
    utterance.chunks.push(pcm);
    utterance.endMs = message.endMs;
    utterance.silenceMs = voice ? 0 : utterance.silenceMs + (message.endMs - message.startMs);
    const duration = utterance.endMs - utterance.startMs;
    if (utterance.silenceMs >= SILENCE_FINAL_MS) {
      state.utterance = null;
      state.speechActive = false;
      this.enqueue(role, state, utterance, true, true);
    } else if (duration >= MAX_UTTERANCE_MS) {
      state.utterance = null;
      this.enqueue(role, state, utterance, true, false);
    } else if (!state.partialController && !state.finalRunning && !state.finalQueue.length &&
               duration >= PARTIAL_AFTER_MS &&
               utterance.endMs - utterance.lastPartialMs >= PARTIAL_INTERVAL_MS) {
      utterance.lastPartialMs = utterance.endMs;
      this.enqueue(role, state, utterance, false);
    }
  }

  private enqueue(role: AudioRole, state: RoleState, utterance: Utterance, final: boolean, utteranceEnd = false): void {
    const pcm = Buffer.concat(utterance.chunks);
    const task = {
      pcm, startMs: utterance.startMs, endMs: utterance.endMs, utteranceId: utterance.id,
    };
    if (!final) {
      const controller = new AbortController();
      state.partialController = controller;
      void this.transcribe(pcm, controller.signal).then(content => {
        if (!this.closed && !controller.signal.aborted && content) {
          this.send({
            type: 'asr.result', role, content, final: false,
            startMs: task.startMs, endMs: task.endMs, utteranceId: task.utteranceId,
          });
        }
      }).catch(error => {
        if (!this.closed && !controller.signal.aborted) this.fail(error);
      }).finally(() => {
        if (state.partialController === controller) state.partialController = null;
      });
      return;
    }
    state.partialController?.abort();
    if (state.finalQueue.filter(item => item.type === 'result').length >= MAX_QUEUED_FINALS) {
      this.fail('ASR provider is too slow; final transcription queue is full');
      return;
    }
    state.finalQueue.push({ type: 'result', ...task, utteranceEnd });
    this.pumpFinal(role, state);
  }

  private enqueueEnd(role: AudioRole, state: RoleState, endMs: number): void {
    state.finalQueue.push({ type: 'end', endMs });
    this.pumpFinal(role, state);
  }

  private async transcribe(pcm: Buffer, signal: AbortSignal): Promise<string> {
    if (!this.config) throw new Error('ASR session is not ready');
    if (signal.aborted || this.controller.signal.aborted) throw new Error('ASR request cancelled');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    this.controller.signal.addEventListener('abort', cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let onAbort: (() => void) | undefined;
    const cancellation = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error(timedOut ? 'ASR provider timed out' : 'ASR request cancelled'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, PROVIDER_TIMEOUT_MS);
    });
    if (signal.aborted || this.controller.signal.aborted) controller.abort();
    if (controller.signal.aborted) onAbort?.();
    try {
      return await Promise.race([
        Promise.resolve().then(() => this.provider.transcribe({
          pcm, model: this.config!.model, language: this.config!.language,
          baseUrl: this.config!.baseUrl, apiKey: this.config!.apiKey,
          signal: controller.signal,
        })),
        cancellation,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      signal.removeEventListener('abort', cancel);
      this.controller.signal.removeEventListener('abort', cancel);
    }
  }

  private pumpFinal(role: AudioRole, state: RoleState): void {
    if (this.closed || state.finalRunning) return;
    const task = state.finalQueue.shift();
    if (!task) {
      for (const resolve of state.idleWaiters.splice(0)) resolve();
      return;
    }
    if (task.type === 'end') {
      this.send({ type: 'asr.utterance.end', role, endMs: task.endMs });
      this.pumpFinal(role, state);
      return;
    }
    state.finalRunning = true;
    void this.transcribe(task.pcm, this.controller.signal).then(content => {
      if (!this.closed && content) {
        this.send({
          type: 'asr.result', role, content, final: true, utteranceEnd: task.utteranceEnd,
          startMs: task.startMs, endMs: task.endMs, utteranceId: task.utteranceId,
        });
      }
    }).catch(error => {
      if (!this.closed) this.fail(error);
    }).finally(() => {
      state.finalRunning = false;
      this.pumpFinal(role, state);
    });
  }

  private waitForFinals(state: RoleState): Promise<void> {
    if (this.closed || (!state.finalRunning && !state.finalQueue.length)) return Promise.resolve();
    return new Promise(resolve => state.idleWaiters.push(resolve));
  }

  private async end(): Promise<void> {
    this.ending = true;
    for (const role of ['interviewer', 'self'] as const) {
      const state = this.roles[role];
      if (state.utterance) {
        this.enqueue(role, state, state.utterance, true, true);
        state.utterance = null;
      } else if (state.speechActive) {
        this.enqueueEnd(role, state, state.lastEndMs);
      }
      state.speechActive = false;
    }
    await Promise.all(Object.values(this.roles).map(role => this.waitForFinals(role)));
    if (!this.closed) {
      this.send({ type: 'session.ended' });
      this.socket.close(1000, 'session ended');
      this.close();
    }
  }
}
