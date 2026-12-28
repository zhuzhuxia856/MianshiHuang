import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import type { BillingStore } from './store';

const XFYUN_ENDPOINT = 'wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1';
const MAX_CHAT_BYTES = 3_000_000;
const MAX_PROVIDER_OUTPUT = 2_000_000;

export interface ProviderConfig {
  llmBaseUrl?: string;
  llmModel?: string;
  visionModel?: string;
  llmKey?: string;
  xfyunAppId?: string;
  xfyunAccessKeyId?: string;
  xfyunAccessKeySecret?: string;
  xfyunEndpoint?: string;
}

export class ProviderAccessExpiredError extends Error {}

export function llmConfigured(config: ProviderConfig): boolean {
  if (!config.llmBaseUrl || !config.llmModel || !config.llmKey) return false;
  try { chatEndpoint(config); return true; }
  catch { return false; }
}

export function asrConfigured(config: ProviderConfig): boolean {
  return Boolean(config.xfyunAppId && config.xfyunAccessKeyId && config.xfyunAccessKeySecret);
}

function chatEndpoint(config: ProviderConfig): string {
  const url = new URL(config.llmBaseUrl!);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('模型服务地址必须使用 HTTPS');
  }
  if (url.username || url.password || url.hash || url.search) throw new Error('模型服务地址不能包含凭证或参数');
  const basePath = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  url.pathname = `${basePath}/chat/completions`.replace(/\/+/g, '/');
  return url.toString();
}

function validMessages(messages: unknown): messages is { role: string; content: unknown }[] {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 20) return false;
  return messages.every((message) => {
    if (!message || typeof message !== 'object' || !['system', 'user', 'assistant'].includes(message.role)) return false;
    if (typeof message.content === 'string') return message.content.length <= 40_000;
    if (!Array.isArray(message.content) || message.content.length < 1 || message.content.length > 4) return false;
    return message.content.every((part: unknown) => {
      if (!part || typeof part !== 'object') return false;
      const value = part as { type?: unknown; text?: unknown; image_url?: { url?: unknown; detail?: unknown } };
      return value.type === 'text' ? typeof value.text === 'string' && value.text.length <= 40_000
        : value.type === 'image_url' && typeof value.image_url?.url === 'string' &&
          /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value.image_url.url) && value.image_url.url.length <= 2_100_000;
    });
  });
}

export async function forwardChat(input: Record<string, unknown>, config: ProviderConfig, response: ServerResponse,
  assertEntitlement?: () => void, shutdownSignal?: AbortSignal): Promise<void> {
  if (!llmConfigured(config)) throw new Error('模型服务尚未配置');
  if (!validMessages(input.messages) || JSON.stringify(input.messages).length > MAX_CHAT_BYTES || typeof input.stream !== 'boolean') {
    throw new RangeError('模型请求内容无效或过大');
  }
  const vision = input.messages.some((message) => Array.isArray(message.content));
  const maxTokens = input.max_tokens === undefined ? undefined : Number(input.max_tokens);
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096)) {
    throw new RangeError('模型输出上限无效');
  }
  const controller = new AbortController();
  const abortForShutdown = () => controller.abort();
  shutdownSignal?.addEventListener('abort', abortForShutdown, { once: true });
  if (shutdownSignal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  response.on('close', () => { if (!response.writableEnded) controller.abort(); });
  let accessError: ProviderAccessExpiredError | null = null;
  const checkEntitlement = () => {
    if (!assertEntitlement) return;
    try { assertEntitlement(); }
    catch (error) {
      accessError = error instanceof ProviderAccessExpiredError ? error
        : new ProviderAccessExpiredError('面试计时会话已结束');
      controller.abort();
      throw accessError;
    }
  };
  const entitlementTimer = assertEntitlement ? setInterval(() => {
    try { checkEntitlement(); } catch { /* Abort a stream waiting for its next chunk. */ }
  }, 1_000) : null;
  try {
    checkEntitlement();
    const upstream = await fetch(chatEndpoint(config), {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { Authorization: `Bearer ${config.llmKey}`, 'Content-Type': 'application/json', Accept: input.stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify({ model: vision ? config.visionModel || config.llmModel : config.llmModel,
        messages: input.messages, stream: input.stream, ...(maxTokens ? { max_tokens: maxTokens } : {}) }),
    });
    checkEntitlement();
    if (!upstream.ok) throw new Error(`模型服务返回 HTTP ${upstream.status}`);
    if (!upstream.body) throw new Error('模型服务没有返回内容');
    response.writeHead(200, { 'Content-Type': upstream.headers.get('content-type')?.includes('text/event-stream')
      ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const reader = upstream.body.getReader();
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      checkEntitlement();
      bytes += value.length;
      if (bytes > MAX_PROVIDER_OUTPUT) throw new Error('模型响应过长');
      if (!response.write(value)) await once(response, 'drain', { signal: controller.signal });
    }
    response.end();
  } catch (error) {
    controller.abort();
    if (accessError) throw accessError;
    throw error;
  } finally {
    clearTimeout(timeout);
    if (entitlementTimer) clearInterval(entitlementTimer);
    shutdownSignal?.removeEventListener('abort', abortForShutdown);
  }
}

export function signedXfyunUrl(config: ProviderConfig, now = new Date(), uuid = randomUUID()): string {
  if (!asrConfigured(config)) throw new Error('讯飞语音服务尚未配置');
  const params: Record<string, string> = {
    accessKeyId: config.xfyunAccessKeyId!, appId: config.xfyunAppId!, audio_encode: 'pcm_s16le',
    lang: 'autodialect', samplerate: '16000',
    utc: `${new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 19)}+0800`, uuid,
  };
  const base = Object.keys(params).sort().map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`).join('&');
  const signature = createHmac('sha1', config.xfyunAccessKeySecret!).update(base).digest('base64');
  return `${config.xfyunEndpoint ?? XFYUN_ENDPOINT}?${base}&signature=${encodeURIComponent(signature)}`;
}

export interface ProviderTestResult { ok: boolean; message: string; latencyMs: number }

export async function testProviderConnection(kind: 'llm' | 'asr', config: ProviderConfig): Promise<ProviderTestResult> {
  const startedAt = Date.now();
  const result = (ok: boolean, message: string): ProviderTestResult =>
    ({ ok, message, latencyMs: Date.now() - startedAt });
  if (kind === 'llm') {
    if (!llmConfigured(config)) return result(false, '请先填写有效的 API 地址、模型名称和 API Key');
    try {
      const upstream = await fetch(chatEndpoint(config), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${config.llmKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.llmModel, stream: false, max_tokens: 32,
          messages: [{ role: 'user', content: '请只回复：连接成功' }] }),
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return result(false, `模型服务返回 HTTP ${upstream.status}，请检查地址、模型名、Key 和账户额度`);
      }
      if (!upstream.body) return result(false, '模型服务没有返回内容');
      const reader = upstream.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 65_536) {
          await reader.cancel();
          return result(false, '模型响应过长，无法完成测试');
        }
        chunks.push(value);
      }
      let payload: { choices?: { message?: { content?: unknown } }[] };
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return result(false, '模型服务返回的不是有效 JSON'); }
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) return result(false, '模型已连接，但没有返回回答内容');
      return result(true, '模型连接成功，已收到回答');
    } catch {
      return result(false, '模型连接失败或超时，请检查网络和 API 地址');
    }
  }
  if (!asrConfigured(config)) return result(false, '请先填写讯飞 AppID、AccessKeyId 和 AccessKeySecret');
  return new Promise<ProviderTestResult>((resolve) => {
    let socket: WebSocket;
    try { socket = new WebSocket(signedXfyunUrl(config), { handshakeTimeout: 10_000, maxPayload: 65_536 }); }
    catch { resolve(result(false, '讯飞连接创建失败，请检查配置和网络')); return; }
    let settled = false;
    const finish = (ok: boolean, message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.terminate();
      resolve(result(ok, message));
    };
    const timer = setTimeout(() => finish(false, '讯飞连接或鉴权超时，请检查网络、密钥和账户额度'), 10_000);
    socket.on('message', (raw) => {
      try {
        const message = JSON.parse(raw.toString()) as { action?: unknown; msg_type?: unknown;
          res_type?: unknown; code?: unknown; sessionId?: unknown; sid?: unknown; data?: unknown };
        const data = message.data && typeof message.data === 'object' ? message.data as Record<string, unknown> : {};
        if (message.action === 'error' || message.msg_type === 'error' ||
          (message.res_type === 'frc' && data.normal !== true)) {
          const code = String(message.code ?? data.code ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16);
          finish(false, `讯飞鉴权或服务失败${code ? `（代码 ${code}）` : ''}，请检查密钥和额度`);
        } else if ((message.action === 'started' || message.msg_type === 'action') &&
          [message.sessionId, message.sid, data.sessionId, data.sid, message.data]
            .some((value) => typeof value === 'string' && Boolean(value.trim()))) {
          finish(true, '讯飞连接及鉴权成功');
        }
      } catch { /* Wait for a recognized authentication response. */ }
    });
    socket.on('error', () => finish(false, '讯飞连接失败，请检查网络和服务地址'));
    socket.on('close', () => finish(false, '讯飞连接已关闭，未完成鉴权'));
  });
}

function rejectUpgrade(socket: Duplex, status: number): void {
  socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function attachAsrProxy(server: Server, store: BillingStore, config: ProviderConfig): () => void {
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 65_536,
    handleProtocols: (protocols) => protocols.has('coach.v1') ? 'coach.v1' : false });
  const upstreams = new Set<WebSocket>();
  let stopping = false;
  const closeConnections = () => {
    if (stopping) return;
    stopping = true;
    for (const upstream of upstreams) upstream.terminate();
    for (const client of websocketServer.clients) client.terminate();
    websocketServer.close();
  };
  server.on('close', closeConnections);
  const connections = new Map<string, number>();
  server.on('upgrade', (request, socket, head) => {
    if (stopping) return rejectUpgrade(socket, 503);
    const url = new URL(request.url ?? '/', 'http://localhost');
    const testMode = url.pathname === '/v1/provider/asr-test';
    if (!testMode && url.pathname !== '/v1/provider/asr') return rejectUpgrade(socket, 404);
    if (!asrConfigured(config)) return rejectUpgrade(socket, 503);
    const leaseId = url.searchParams.get('lease') ?? '';
    const protocols = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((part) => part.trim());
    const token = protocols.find((part) => /^t\.[A-Za-z0-9_-]{43}$/.test(part))?.slice(2) ?? '';
    const account = token ? store.accountForToken(token) : null;
    if (!account || (!testMode && !/^[0-9a-f-]{36}$/.test(leaseId))) return rejectUpgrade(socket, 401);
    const connectionKey = testMode ? `${account.id}:test` : leaseId;
    if ((connections.get(connectionKey) ?? 0) >= (testMode ? 1 : 2)) return rejectUpgrade(socket, 429);
    try {
      if (testMode) store.authorizeProvider(account.id, 'asr-test');
      else store.asrLeaseForProxy(account.id, leaseId);
    }
    catch { return rejectUpgrade(socket, 403); }
    connections.set(connectionKey, (connections.get(connectionKey) ?? 0) + 1);
    websocketServer.handleUpgrade(request, socket, head, (client) => {
      let upstream: WebSocket;
      try { upstream = new WebSocket(signedXfyunUrl(config), { maxPayload: 1_048_576 }); }
      catch {
        connections.set(connectionKey, Math.max(0, (connections.get(connectionKey) ?? 1) - 1));
        client.close(1011, '语音服务连接失败');
        return;
      }
      upstreams.add(upstream);
      const pending: { data: Buffer; binary: boolean }[] = [];
      let pendingBytes = 0;
      let testBytes = 0;
      let testTimer: ReturnType<typeof setTimeout> | null = null;
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        upstreams.delete(upstream);
        clearInterval(leaseTimer);
        if (testTimer) clearTimeout(testTimer);
        connections.set(connectionKey, Math.max(0, (connections.get(connectionKey) ?? 1) - 1));
        if (upstream.readyState === WebSocket.OPEN) upstream.close();
        else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        if (client.readyState === WebSocket.OPEN) client.close();
      };
      const authorized = () => {
        if (store.accountForToken(token)?.id === account.id &&
          (!testMode || store.getAccount(account.id).balanceSeconds > 0)) return true;
        dispose();
        return false;
      };
      if (testMode) testTimer = setTimeout(dispose, 30_000);
      const flush = () => {
        if (!authorized()) return;
        if (upstream.readyState !== WebSocket.OPEN || client.readyState !== WebSocket.OPEN) return;
        if (!testMode) {
          let lease;
          try { lease = store.asrLeaseForProxy(account.id, leaseId); }
          catch { dispose(); return; }
          if (lease.status === 'reserved') return;
        }
        for (const packet of pending) {
          try { if (!testMode && !store.authorizeAsrPacket(account.id, leaseId, packet.data.length)) { dispose(); return; } }
          catch { dispose(); return; }
          upstream.send(packet.data, { binary: packet.binary });
        }
        pending.length = 0;
        pendingBytes = 0;
      };
      const leaseTimer = setInterval(flush, 500);
      upstream.on('open', flush);
      upstream.on('message', (data, binary) => {
        if (authorized() && client.readyState === WebSocket.OPEN) client.send(data, { binary });
      });
      upstream.on('close', dispose);
      upstream.on('error', dispose);
      client.on('message', (data, binary) => {
        if (!authorized()) return;
        let leaseStatus: 'reserved' | 'active' | 'ended' | null = null;
        if (!testMode) {
          try { leaseStatus = store.asrLeaseForProxy(account.id, leaseId).status; }
          catch { dispose(); return; }
        }
        const packet = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        testBytes += packet.length;
        if (packet.length > 65_536 || pendingBytes + packet.length > 256 * 1024 || upstream.bufferedAmount > 256 * 1024 ||
          (testMode && testBytes > 640_000)) {
          client.close(1009, '音频缓冲已满'); return;
        }
        if ((testMode || leaseStatus !== 'reserved') && upstream.readyState === WebSocket.OPEN && pending.length === 0) {
          try { if (!testMode && !store.authorizeAsrPacket(account.id, leaseId, packet.length)) { dispose(); return; } }
          catch { dispose(); return; }
          upstream.send(packet, { binary });
        } else {
          pending.push({ data: packet, binary });
          pendingBytes += packet.length;
          flush();
        }
      });
      client.on('close', dispose);
      client.on('error', dispose);
    });
  });
  return closeConnections;
}
