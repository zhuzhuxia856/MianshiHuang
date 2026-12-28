import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEmitter, once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { createBillingServer } from './index';
import { forwardChat, llmConfigured, testProviderConnection } from './providers';
import { BillingStore } from './store';

const servers: Server[] = [];
const stores: BillingStore[] = [];
const sockets: WebSocket[] = [];
const testWebSocketServers: WebSocketServer[] = [];

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  sockets.length = 0;
  for (const server of testWebSocketServers) await new Promise<void>((resolve) => server.close(() => resolve()));
  testWebSocketServers.length = 0;
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  servers.length = 0;
  for (const store of stores) store.close();
  stores.length = 0;
});

describe('server-side provider boundaries', () => {
  it('waits for the authenticated speech started event before reporting test success', async () => {
    const httpServer = createServer();
    const speechServer = new WebSocketServer({ server: httpServer });
    testWebSocketServers.push(speechServer);
    const base = await listen(httpServer);
    speechServer.on('connection', (socket) => {
      socket.send(JSON.stringify({ action: 'started', data: { sessionId: 'session-1' } }));
    });
    const result = await testProviderConnection('asr', {
      xfyunEndpoint: `${base.replace('http:', 'ws:')}/ast/communicate/v1`,
      xfyunAppId: 'app-id', xfyunAccessKeyId: 'access-id', xfyunAccessKeySecret: 'secret-key',
    });
    expect(result).toMatchObject({ ok: true, message: '讯飞连接及鉴权成功' });
    expect(JSON.stringify(result)).not.toContain('secret-key');
  });

  it('treats malformed or insecure model endpoints as unavailable', () => {
    const config = { llmBaseUrl: 'https://model.example.com/v1', llmModel: 'test-model', llmKey: 'test-key' };
    expect(llmConfigured(config)).toBe(true);
    for (const llmBaseUrl of ['model.example.com/v1', 'http://model.example.com/v1',
      'https://model.example.com/v1?key=secret']) {
      expect(llmConfigured({ ...config, llmBaseUrl })).toBe(false);
    }
  });

  it('stops waiting for downstream drain when the client disconnects', async () => {
    const upstream = new Response('data: answer\n\n', { status: 200,
      headers: { 'Content-Type': 'text/event-stream' } });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream);
    let didWrite!: () => void;
    const wrote = new Promise<void>((resolve) => { didWrite = resolve; });
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead: () => undefined,
      write: () => { didWrite(); return false; },
      end: () => undefined,
    }) as unknown as ServerResponse;
    try {
      const running = forwardChat({ stream: true, messages: [{ role: 'user', content: '你好' }] }, {
        llmBaseUrl: 'http://127.0.0.1:9999/v1', llmModel: 'test-model', llmKey: 'test-key',
      }, response);
      await wrote;
      response.emit('close');
      await expect(running).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('requires a paid account and active lease, and keeps the provider key and model on the server', async () => {
    let upstreamBody: Record<string, unknown> | null = null;
    let upstreamAuth = '';
    const upstream = createServer(async (request, response) => {
      upstreamAuth = request.headers.authorization ?? '';
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      upstreamBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: '已连接' } }] }));
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('proxy-tester');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const body = JSON.stringify({ model: 'client-expensive-model', stream: false,
      messages: [{ role: 'user', content: '你好' }] });
    const send = (purpose: string, leaseId?: string) => fetch(`${base}/v1/provider/chat/${purpose}`, {
      method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json',
        ...(leaseId ? { 'X-Coach-Lease': leaseId } : {}) }, body,
    });
    expect((await send('prep')).status).toBe(403);
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    expect((await send('prep')).status).toBe(200);
    expect(upstreamAuth).toBe('Bearer server-only-key');
    expect(upstreamBody).toMatchObject({ model: 'server-model', stream: false });
    expect((await send('interview')).status).toBe(403);
    const lease = store.startLease(account.account.id);
    expect((await send('interview', lease.lease.id)).status).toBe(403);
    store.activateLease(account.account.id, lease.lease.id);
    expect((await send('interview', lease.lease.id)).status).toBe(200);
    store.endLease(account.account.id, lease.lease.id);
    expect((await send('interview', lease.lease.id)).status).toBe(403);
  });

  it('limits a paid account to one in-flight model request', async () => {
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let upstreamRequests = 0;
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Wait until the request body is complete. */ }
      upstreamRequests += 1;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
      if (upstreamRequests === 1) await firstReleased;
      response.end('data: [DONE]\n\n');
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('concurrent-model');
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = store.startLease(account.account.id);
    store.activateLease(account.account.id, lease.lease.id);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const send = () => fetch(`${base}/v1/provider/chat/interview`, {
      method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json',
        'X-Coach-Lease': lease.lease.id },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: '你好' }] }),
    });
    const first = await send();
    const reader = first.body!.getReader();
    try {
      expect(first.status).toBe(200);
      expect((await reader.read()).done).toBe(false);
      expect((await send()).status).toBe(429);
      expect(upstreamRequests).toBe(1);
      let responseClosed!: () => void;
      const closed = new Promise<void>((resolve) => { responseClosed = resolve; });
      const reachedBackend = new Promise<void>((resolve) => server.once('request', (_request, response) => {
        response.once('close', responseClosed);
        resolve();
      }));
      const abandoned = httpRequest(`${base}/v1/provider/chat/interview`, { method: 'POST',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json',
          'X-Coach-Lease': lease.lease.id } });
      abandoned.on('error', () => undefined);
      abandoned.end(JSON.stringify({ stream: true, messages: [{ role: 'user', content: '取消的请求' }] }));
      await reachedBackend;
      abandoned.destroy();
      let closeTimer!: ReturnType<typeof setTimeout>;
      try {
        await Promise.race([closed, new Promise<never>((_, reject) => {
          closeTimer = setTimeout(() => reject(new Error('客户端断连未到达服务端')), 1_000);
        })]);
      } finally { clearTimeout(closeTimer); }
      releaseFirst();
      while (!(await reader.read()).done) { /* Drain the completed stream. */ }
      expect(upstreamRequests).toBe(1);
      expect((await send()).status).toBe(200);
      expect(upstreamRequests).toBe(2);
    } finally {
      releaseFirst();
      await reader.cancel().catch(() => undefined);
    }
  });

  it('accepts a new answer after the client cancels the previous stream', async () => {
    let upstreamRequests = 0;
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Wait until the request body is complete. */ }
      upstreamRequests += 1;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
      if (upstreamRequests > 1) response.end('data: [DONE]\n\n');
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('replacement-model');
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = store.startLease(account.account.id);
    store.activateLease(account.account.id, lease.lease.id);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const controller = new AbortController();
    const send = (signal?: AbortSignal) => fetch(`${base}/v1/provider/chat/interview`, {
      method: 'POST', signal, headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json',
        'X-Coach-Lease': lease.lease.id },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: '你好' }] }),
    });
    const first = await send(controller.signal);
    const reader = first.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      controller.abort();
      const replacement = await send();
      expect(replacement.status).toBe(200);
      expect(upstreamRequests).toBe(2);
      await replacement.arrayBuffer();
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  });

  it('closes an in-flight model stream when the paid lease ends', async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Wait until the request body is complete. */ }
      response.on('close', upstreamClosed);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('stream-tester');
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = store.startLease(account.account.id);
    store.activateLease(account.account.id, lease.lease.id);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const answer = await fetch(`${base}/v1/provider/chat/interview`, {
      method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json',
        'X-Coach-Lease': lease.lease.id },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: '你好' }] }),
    });
    expect(answer.status).toBe(200);
    const reader = answer.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    store.endLease(account.account.id, lease.lease.id);
    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('模型上游没有停止')), 3_000))]);
    await reader.cancel().catch(() => undefined);
  });

  it('aborts an in-flight model stream before stopping the HTTP server', async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Wait until the request body is complete. */ }
      response.on('close', upstreamClosed);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('shutdown-model');
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = store.startLease(account.account.id);
    store.activateLease(account.account.id, lease.lease.id);
    const { server, closeProviders } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const answer = await fetch(`${base}/v1/provider/chat/interview`, {
      method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json',
        'X-Coach-Lease': lease.lease.id },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: '你好' }] }),
    });
    const reader = answer.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    closeProviders();
    await Promise.race([Promise.all([closed, new Promise<void>((resolve) => server.close(() => resolve()))]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('模型流阻止服务退出')), 3_000))]);
    servers.splice(servers.indexOf(server), 1);
    await reader.cancel().catch(() => undefined);
  });

  it.each(['interview', 'prep', 'test'])('closes an in-flight %s model stream after logout', async (purpose) => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Wait until the request body is complete. */ }
      response.on('close', upstreamClosed);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken(`logout-${purpose}`);
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = purpose === 'interview' ? store.startLease(account.account.id) : null;
    if (lease) store.activateLease(account.account.id, lease.lease.id);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const auth = { Authorization: `Bearer ${account.token}` };
    const body = JSON.stringify({ stream: true, messages: [{ role: 'user', content: '你好' }] });
    const answer = await fetch(`${base}/v1/provider/chat/${purpose}`, {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json',
        ...(lease ? { 'X-Coach-Lease': lease.lease.id } : {}) }, body,
    });
    expect(answer.status).toBe(200);
    const reader = answer.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect((await fetch(`${base}/v1/auth/logout`, { method: 'POST', headers: auth })).status).toBe(200);
    await Promise.race([closed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('退出后模型上游没有停止')), 3_000))]);
    expect((await fetch(`${base}/v1/me`, { headers: auth })).status).toBe(401);
    await reader.cancel().catch(() => undefined);
  });

  it.each(['prep', 'test'] as const)('closes an in-flight %s model stream when the balance is refunded', async (purpose) => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) { /* Wait for the request body. */ }
      response.on('close', upstreamClosed);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n');
    });
    const provider = await listen(upstream);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken(`refund-${purpose}`);
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      llmBaseUrl: `${provider}/v1`, llmModel: 'server-model', llmKey: 'server-only-key',
    });
    const base = await listen(server);
    const answer = await fetch(`${base}/v1/provider/chat/${purpose}`, {
      method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: '你好' }] }),
    });
    expect(answer.status).toBe(200);
    const reader = answer.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    store.reserveRefund(order.id, '用户申请退款');
    expect(store.getAccount(account.account.id).balanceSeconds).toBe(0);
    await Promise.race([closed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('余额归零后模型上游没有停止')), 3_000))]);
    await reader.cancel().catch(() => undefined);
  });

  it('buffers setup audio and bounds ASR finalization after billing ends', async () => {
    const upstreamHttp = createServer();
    const upstreamWebSocket = new WebSocketServer({ server: upstreamHttp });
    upstreamWebSocket.on('connection', (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })));
    const provider = await listen(upstreamHttp);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('asr-tester');
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = store.startLease(account.account.id);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-id', xfyunAccessKeySecret: 'test-secret',
      xfyunEndpoint: provider.replace('http:', 'ws:') + '/asr',
    });
    const base = await listen(server);
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/v1/provider/asr?lease=${lease.lease.id}`,
      ['coach.v1', `t.${account.token}`]);
    sockets.push(socket);
    await once(socket, 'open');
    let received = false;
    socket.on('message', () => { received = true; });
    socket.send(Buffer.from('pcm-data'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(received).toBe(false);
    store.activateLease(account.account.id, lease.lease.id);
    await Promise.race([once(socket, 'message'), new Promise((_, reject) => setTimeout(() => reject(new Error('ASR proxy timed out')), 2000))]);
    expect(received).toBe(true);
    store.endLease(account.account.id, lease.lease.id);
    expect(() => store.leaseForProxy(account.account.id, lease.lease.id)).toThrow('有效的面试计时会话');
    socket.send(Buffer.from('tail'));
    const [tail] = await Promise.race([once(socket, 'message'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ASR finalization timed out')), 2000))]);
    expect(Buffer.from(tail).toString()).toBe('tail');
    socket.send(Buffer.alloc(64_000));
    await Promise.race([once(socket, 'close'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ASR finalization limit was not enforced')), 2000))]);
    upstreamWebSocket.close();
  });

  it('keeps bounded ASR finalization available after automatic lease settlement', async () => {
    const upstreamHttp = createServer();
    const upstreamWebSocket = new WebSocketServer({ server: upstreamHttp });
    upstreamWebSocket.on('connection', (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })));
    const provider = await listen(upstreamHttp);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const now = Date.now();
    const account = store.issueDevToken('automatic-asr-tail', now);
    const order = store.createOrder(account.account.id, 1, 100, now);
    store.creditPaidOrder(order.id, 100, now);
    const lease = store.startLease(account.account.id, now);
    store.activateLease(account.account.id, lease.lease.id, now);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-id', xfyunAccessKeySecret: 'test-secret',
      xfyunEndpoint: provider.replace('http:', 'ws:') + '/asr',
    });
    const base = await listen(server);
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/v1/provider/asr?lease=${lease.lease.id}`,
      ['coach.v1', `t.${account.token}`]);
    sockets.push(socket);
    await once(socket, 'open');
    socket.send(Buffer.from('before'));
    expect(Buffer.from((await once(socket, 'message'))[0]).toString()).toBe('before');
    store.heartbeat(account.account.id, lease.lease.id, now + 15_000);
    store.settleExpiredLeases(now + 61_000);
    expect(store.getAccount(account.account.id).balanceSeconds).toBe(0);
    expect(() => store.leaseForProxy(account.account.id, lease.lease.id)).toThrow('有效的面试计时会话');
    socket.send(Buffer.from('tail'));
    const [tail] = await Promise.race([once(socket, 'message'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('自动结束后的语音收尾失败')), 2_000))]);
    expect(Buffer.from(tail).toString()).toBe('tail');
    socket.close();
    await once(socket, 'close');
    upstreamWebSocket.close();
  });

  it.each(['asr', 'asr-test'])('closes an existing %s connection after logout', async (mode) => {
    const upstreamHttp = createServer();
    const upstreamWebSocket = new WebSocketServer({ server: upstreamHttp });
    const connected = new Promise<WebSocket>((resolve) => upstreamWebSocket.once('connection', resolve));
    upstreamWebSocket.on('connection', (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })));
    const provider = await listen(upstreamHttp);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken(`logout-${mode}`);
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = mode === 'asr' ? store.startLease(account.account.id) : null;
    if (lease) store.activateLease(account.account.id, lease.lease.id);
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-id', xfyunAccessKeySecret: 'test-secret',
      xfyunEndpoint: provider.replace('http:', 'ws:') + '/asr',
    });
    const base = await listen(server);
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/v1/provider/${mode}${lease ? `?lease=${lease.lease.id}` : ''}`,
      ['coach.v1', `t.${account.token}`]);
    sockets.push(socket);
    await once(socket, 'open');
    const upstreamSocket = await connected;
    const upstreamClosed = once(upstreamSocket, 'close');
    socket.send(Buffer.from('audio'));
    expect(Buffer.from((await once(socket, 'message'))[0]).toString()).toBe('audio');
    expect((await fetch(`${base}/v1/auth/logout`, { method: 'POST',
      headers: { Authorization: `Bearer ${account.token}` } })).status).toBe(200);
    await Promise.race([Promise.all([once(socket, 'close'), upstreamClosed]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('退出后语音连接没有关闭')), 3_000))]);
    upstreamWebSocket.close();
  });

  it('closes both ASR sockets before stopping the HTTP server', async () => {
    const upstreamHttp = createServer();
    const upstreamWebSocket = new WebSocketServer({ server: upstreamHttp });
    const upstreamConnected = new Promise<WebSocket>((resolve) => upstreamWebSocket.once('connection', resolve));
    const provider = await listen(upstreamHttp);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('shutdown-asr');
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const lease = store.startLease(account.account.id);
    const { server, closeProviders } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-id', xfyunAccessKeySecret: 'test-secret',
      xfyunEndpoint: provider.replace('http:', 'ws:') + '/asr',
    });
    const base = await listen(server);
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/v1/provider/asr?lease=${lease.lease.id}`,
      ['coach.v1', `t.${account.token}`]);
    sockets.push(socket);
    await once(socket, 'open');
    const upstreamSocket = await upstreamConnected;
    const downstreamClosed = once(socket, 'close');
    const upstreamClosed = once(upstreamSocket, 'close');
    closeProviders();
    await Promise.race([Promise.all([downstreamClosed, upstreamClosed]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('关闭服务时语音连接没有退出')), 2_000))]);
    await Promise.race([new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('HTTP 服务没有退出')), 2_000))]);
    servers.splice(servers.indexOf(server), 1);
    upstreamWebSocket.close();
  });

  it('limits server-managed ASR tests to paid accounts and five connections per day', async () => {
    const upstreamHttp = createServer();
    const upstreamWebSocket = new WebSocketServer({ server: upstreamHttp });
    upstreamWebSocket.on('connection', (socket) => socket.on('message', (data, binary) => socket.send(data, { binary })));
    const provider = await listen(upstreamHttp);
    const store = new BillingStore(':memory:');
    stores.push(store);
    const account = store.issueDevToken('asr-test-user');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-id', xfyunAccessKeySecret: 'test-secret',
      xfyunEndpoint: provider.replace('http:', 'ws:') + '/asr',
    });
    const base = await listen(server);
    const connect = () => {
      const socket = new WebSocket(`${base.replace('http:', 'ws:')}/v1/provider/asr-test`,
        ['coach.v1', `t.${account.token}`]);
      sockets.push(socket);
      return socket;
    };
    const rejection = (socket: WebSocket) => new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once('error', reject);
    });

    expect(await rejection(connect())).toBe(403);
    const order = store.createOrder(account.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    for (let attempt = 0; attempt < 5; attempt++) {
      const socket = connect();
      await once(socket, 'open');
      socket.send(Buffer.from('test-audio'));
      const [message] = await once(socket, 'message');
      expect(Buffer.from(message).toString()).toBe('test-audio');
      socket.close();
      await once(socket, 'close');
    }
    expect(await rejection(connect())).toBe(403);
    upstreamWebSocket.close();
  });
});
