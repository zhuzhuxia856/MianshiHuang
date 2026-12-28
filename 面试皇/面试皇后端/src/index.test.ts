import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPasswordHash } from './adminAuth';
import { BillingStore } from './store';
import { createBillingServer, fromEnvironment, normalizePublicUrl, validateServerConfig } from './index';

const open: { server: Server; store: BillingStore }[] = [];
const temporaryDirectories: string[] = [];
afterEach(async () => {
  for (const item of open) {
    await new Promise<void>((resolve) => item.server.close(() => resolve()));
    item.store.close();
  }
  open.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories) {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true });
  }
  temporaryDirectories.length = 0;
});

describe('billing HTTP API', () => {
  it('authorizes direct model calls only for paid users with an active lease', async () => {
    const store = new BillingStore(':memory:');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '',
      plans: [], devAuth: true,
    });
    open.push({ server, store });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, token?: string, body: object = {}) => fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const login = await (await post('/dev/login', undefined, { name: 'own-model-test' })).json() as { token: string };
    const authPath = '/v1/provider/own/interview';
    expect((await post(authPath)).status).toBe(401);
    expect((await post(authPath, login.token)).status).toBe(403);
    expect((await post('/dev/credit', login.token, { minutes: 30 })).status).toBe(200);
    const started = await (await post('/v1/interviews/start', login.token, { llmProviderMode: 'custom' })).json() as
      { lease: { id: string } };
    expect((await post(authPath, login.token, { leaseId: started.lease.id })).status).toBe(403);
    await post(`/v1/interviews/${started.lease.id}/activate`, login.token);
    expect((await post(authPath, login.token, { leaseId: started.lease.id })).status).toBe(200);
    await post(`/v1/interviews/${started.lease.id}/end`, login.token);
    expect((await post(authPath, login.token, { leaseId: started.lease.id })).status).toBe(403);
  });

  it('rejects incomplete administrator and invalid price settings before accepting WeChat users', () => {
    const config = { publicUrl: 'https://coach.example.com', openAppId: 'wx-app', openAppSecret: 'wx-secret',
      payAppId: '', merchantId: '', merchantSerial: '', merchantPrivateKeyPath: '',
      platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      adminUser: '', adminPasswordHash: '' };
    expect(() => validateServerConfig(config)).toThrow('COACH_ADMIN_USER');
    config.adminUser = 'owner';
    config.adminPasswordHash = 'scrypt:invalid:hash';
    expect(() => validateServerConfig(config)).toThrow('COACH_ADMIN_PASSWORD_HASH');
    config.adminPasswordHash = createPasswordHash('correct-horse-42');
    expect(() => validateServerConfig(config)).not.toThrow();
    config.adminUser = ' owner ';
    expect(() => validateServerConfig(config)).toThrow('COACH_ADMIN_USER');
    for (const price of ['0', '19.9', 'abc']) {
      vi.stubEnv('COACH_PRICE_30_FEN', price);
      expect(() => fromEnvironment()).toThrow('COACH_PRICE_30_FEN');
    }
    vi.stubEnv('COACH_PRICE_30_FEN', '990');
    vi.stubEnv('COACH_SALES_PAUSED', 'yes');
    expect(() => fromEnvironment()).toThrow('COACH_SALES_PAUSED');
    vi.stubEnv('COACH_SALES_PAUSED', '1');
    expect(fromEnvironment().salesPaused).toBe(true);
    vi.stubEnv('COACH_TERMS_URL', 'http://example.com/terms');
    expect(() => fromEnvironment()).toThrow('COACH_TERMS_URL');
    for (const address of ['https://localhost/terms', 'https://127.0.0.1/terms',
      'https://192.168.1.2/terms', 'https://terms.local/terms', 'https://terms.local./terms',
      'https://127.0.0.1./terms']) {
      vi.stubEnv('COACH_TERMS_URL', address);
      expect(() => fromEnvironment()).toThrow('COACH_TERMS_URL');
    }
    vi.stubEnv('COACH_TERMS_URL', 'https://example.com/terms');
    vi.stubEnv('COACH_POLICY_VERSION', 'with spaces');
    expect(() => fromEnvironment()).toThrow('COACH_POLICY_VERSION');
  });

  it('accepts only an origin as the public WeChat callback address', () => {
    expect(normalizePublicUrl('https://api.example.com/')).toBe('https://api.example.com');
    expect(normalizePublicUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizePublicUrl('')).toBe('');
    for (const invalid of ['https://api.example.com/base', 'https://api.example.com?x=1',
      'https://user:secret@api.example.com', 'http://api.example.com', 'not-a-url']) {
      expect(() => normalizePublicUrl(invalid)).toThrow('COACH_PUBLIC_URL');
    }
  });

  it('advertises configuration and rejects unauthenticated or unconfigured operations', async () => {
    const store = new BillingStore(':memory:');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '',
      plans: [{ id: 'minutes-30', minutes: 30, amountFen: 990 }],
    });
    open.push({ server, store });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await (await fetch(`${base}/health`)).json()).ok).toBe(true);
    const catalog = await (await fetch(`${base}/v1/plans`)).json() as {
      loginConfigured: boolean; payConfigured: boolean; salesAvailable: boolean; plans: unknown[]
    };
    expect(catalog).toMatchObject({ loginConfigured: false, payConfigured: false, salesAvailable: false });
    expect(catalog.plans).toHaveLength(1);
    expect((await fetch(`${base}/v1/me`)).status).toBe(401);
    expect((await fetch(`${base}/v1/auth/device`, { method: 'POST' })).status).toBe(503);
    expect((await fetch(`${base}/v1/interviews/start`, { method: 'POST' })).status).toBe(401);
  });

  it('reports an unhealthy service when its account database cannot be read', async () => {
    const store = new BillingStore(':memory:');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
    });
    open.push({ server, store });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await fetch(`${base}/health`)).status).toBe(200);
    store.db.exec('ALTER TABLE users RENAME TO users_unavailable');
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ ok: false });
  });

  it('closes an incomplete request body before it can stall shutdown', async () => {
    const store = new BillingStore(':memory:');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [], devAuth: true,
    });
    open.push({ server, store });
    expect(server.requestTimeout).toBe(20_000);
    expect(server.headersTimeout).toBe(10_000);
    server.requestTimeout = 100;
    server.headersTimeout = 100;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    try {
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(`POST /dev/login HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"name":"slow"`);
      let timeout!: ReturnType<typeof setTimeout>;
      const raw = await Promise.race([new Promise<Buffer>((resolve) => socket.once('data', resolve)),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('请求体超时未关闭')), 3_000); })])
        .finally(() => clearTimeout(timeout));
      expect(raw.toString()).toMatch(/^HTTP\/1\.1 408 /);
    } finally { socket.destroy(); }
  });

  it('creates one account for repeated valid WeChat scans and rejects an invalid state', async () => {
    const store = new BillingStore(':memory:');
    const config = {
      publicUrl: '', openAppId: 'wx-app', openAppSecret: 'wx-secret', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
    };
    const { server } = createBillingServer(store, config);
    open.push({ server, store });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config.publicUrl = base;
    const actualFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, options?: RequestInit) => {
      if (String(input).startsWith('https://api.weixin.qq.com/sns/oauth2/access_token')) {
        return Promise.resolve(new Response(JSON.stringify({ openid: 'same-wechat-user' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return actualFetch(input, options);
    }));

    async function scan(): Promise<{ accountId: string; token: string }> {
      const device = await (await actualFetch(`${base}/v1/auth/device`, { method: 'POST' })).json() as { deviceId: string; loginUrl: string };
      const redirect = await actualFetch(device.loginUrl, { redirect: 'manual' });
      expect(redirect.status).toBe(302);
      const state = new URL(redirect.headers.get('location')!).searchParams.get('state')!;
      expect((await actualFetch(`${base}/auth/wechat/callback?state=wrong&code=code`)).status).toBe(400);
      expect((await actualFetch(`${base}/auth/wechat/callback?state=${state}&code=code`)).status).toBe(200);
      const result = await (await actualFetch(`${base}/v1/auth/device/${device.deviceId}`)).json() as { status: string; token: string };
      expect(result.status).toBe('complete');
      const me = await (await actualFetch(`${base}/v1/me`, { headers: { Authorization: `Bearer ${result.token}` } })).json() as {
        account: { id: string; balanceSeconds: number }
      };
      expect(me.account.balanceSeconds).toBe(0);
      return { accountId: me.account.id, token: result.token };
    }

    const first = await scan();
    const second = await scan();
    expect(second.accountId).toBe(first.accountId);
    expect(second.token).not.toBe(first.token);
  });

  it('limits new WeChat login tasks without blocking existing task polls', async () => {
    const store = new BillingStore(':memory:');
    const config = {
      publicUrl: '', openAppId: 'wx-app', openAppSecret: 'wx-secret', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
      loginRequestsPerMinute: 2,
    };
    const { server } = createBillingServer(store, config);
    open.push({ server, store });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config.publicUrl = base;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const first = await fetch(`${base}/v1/auth/device`, { method: 'POST' });
    expect(first.status).toBe(201);
    const device = await first.json() as { deviceId: string };
    expect((await fetch(`${base}/v1/auth/device`, { method: 'POST' })).status).toBe(201);
    expect((await fetch(`${base}/v1/auth/device`, { method: 'POST' })).status).toBe(429);
    expect((await fetch(`${base}/v1/auth/device/${device.deviceId}`)).status).toBe(200);
    now += 60_001;
    expect((await fetch(`${base}/v1/auth/device`, { method: 'POST' })).status).toBe(201);
  });

  it('keeps old orders visible but hides payment QRs when WeChat Pay is unavailable', async () => {
    const store = new BillingStore(':memory:');
    const customer = store.issueDevToken('offline-payment');
    const order = store.createOrder(customer.account.id, 30, 990);
    store.setOrderCodeUrl(order.id, 'weixin://pay/old-order');
    const { server } = createBillingServer(store, {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [],
    });
    open.push({ server, store });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${customer.token}` };
    const list = await fetch(`${base}/v1/orders`, { headers });
    expect((await list.json() as { items: { canResumePayment: boolean }[] }).items[0].canResumePayment).toBe(false);
    expect((await fetch(`${base}/v1/orders/${order.id}`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/v1/orders/${order.id}/qr`, { headers })).status).toBe(503);
  });

  it('keeps local purchase, interview charges and admin ledger consistent across restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'coach-local-flow-'));
    temporaryDirectories.push(directory);
    const dbPath = join(directory, 'billing.sqlite');
    const config = {
      publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
      merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '',
      plans: [], devAuth: true, adminUser: 'owner', adminPasswordHash: createPasswordHash('correct-horse-42'),
    };
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const start = async () => {
      const store = new BillingStore(dbPath);
      const { server } = createBillingServer(store, config);
      const item = { server, store };
      open.push(item);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, item };
    };
    const first = await start();
    const post = (url: string, token?: string, body?: object) => fetch(url, { method: 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const login = await (await post(`${first.base}/dev/login`, undefined, { name: 'tester-1' })).json() as
      { token: string; account: { id: string } };
    const other = await (await post(`${first.base}/dev/login`, undefined, { name: 'tester-2' })).json() as
      { token: string; account: { id: string } };
    expect(other.account.id).not.toBe(login.account.id);
    const credit = await post(`${first.base}/dev/credit`, login.token, { minutes: 30 });
    expect((await credit.json() as { account: { balanceSeconds: number } }).account.balanceSeconds).toBe(1800);
    const started = await (await post(`${first.base}/v1/interviews/start`, login.token)).json() as
      { lease: { id: string; status: string }; account: { balanceSeconds: number } };
    expect(started.lease.status).toBe('reserved');
    expect(started.account.balanceSeconds).toBe(1800);
    const leaseUrl = `${first.base}/v1/interviews/${started.lease.id}`;
    expect((await (await post(`${leaseUrl}/activate`, login.token)).json() as { lease: { status: string } }).lease.status)
      .toBe('active');
    now += 17_000;
    expect((await (await post(`${leaseUrl}/heartbeat`, login.token)).json() as { account: { balanceSeconds: number } })
      .account.balanceSeconds).toBe(1783);
    now += 3_200;
    expect((await (await post(`${leaseUrl}/end`, login.token)).json() as { account: { balanceSeconds: number } })
      .account.balanceSeconds).toBe(1779);
    await new Promise<void>((resolve) => first.item.server.close(() => resolve()));
    first.item.store.close();
    open.splice(open.indexOf(first.item), 1);

    const second = await start();
    const headers = { Authorization: `Bearer ${login.token}` };
    const me = await (await fetch(`${second.base}/v1/me`, { headers })).json() as
      { account: { balanceSeconds: number } };
    expect(me.account.balanceSeconds).toBe(1779);
    const orders = await (await fetch(`${second.base}/v1/orders`, { headers })).json() as
      { items: { minutes: number; status: string }[] };
    expect(orders.items).toMatchObject([{ minutes: 30, status: 'paid' }]);
    const otherMe = await (await fetch(`${second.base}/v1/me`, {
      headers: { Authorization: `Bearer ${other.token}` },
    })).json() as { account: { balanceSeconds: number } };
    expect(otherMe.account.balanceSeconds).toBe(0);
    const adminLogin = await fetch(`${second.base}/admin/api/login`, { method: 'POST',
      headers: { Origin: second.base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) });
    expect(adminLogin.status).toBe(200);
    const adminHeaders = { Cookie: adminLogin.headers.get('set-cookie')!.split(';')[0] };
    const users = await (await fetch(`${second.base}/admin/api/users`, { headers: adminHeaders })).json() as
      { items: { id: string; balanceSeconds: number }[] };
    expect(users.items).toHaveLength(2);
    expect(users.items.find((user) => user.id === login.account.id)?.balanceSeconds).toBe(1779);
    const ledger = await (await fetch(`${second.base}/admin/api/users/${login.account.id}/ledger`, {
      headers: adminHeaders,
    })).json() as { items: { seconds: number }[] };
    expect(ledger.items.map((entry) => entry.seconds).sort((a, b) => a - b)).toEqual([-17, -4, 1800]);
  });
});
