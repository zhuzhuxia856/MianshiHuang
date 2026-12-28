import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPasswordHash, isPasswordHash, verifyPassword } from './adminAuth';
import { createBillingServer } from './index';
import { BillingStore } from './store';

const active: { server: Server; store: BillingStore }[] = [];
const upstreamServers: Server[] = [];
const directories: string[] = [];

async function start(devAuth = false, payment?: { merchantKey: string; verifier: string },
  trustProxyHeaders = false, providerConfigKey = ''): Promise<{ base: string; store: BillingStore }> {
  const store = new BillingStore(':memory:');
  const config = {
    publicUrl: '', openAppId: '', openAppSecret: '', payAppId: payment ? 'pay-app' : '',
    merchantId: payment ? 'merchant-1' : '', merchantSerial: payment ? 'merchant-serial' : '',
    merchantPrivateKeyPath: payment?.merchantKey ?? '', platformVerifierPath: payment?.verifier ?? '',
    platformVerifierSerial: payment ? 'platform-serial' : '', plans: [], devAuth,
    adminUser: 'owner', adminPasswordHash: createPasswordHash('correct-horse-42'), trustProxyHeaders, providerConfigKey,
  };
  const { server } = createBillingServer(store, config);
  active.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicUrl = base;
  return { base, store };
}

afterEach(async () => {
  for (const { server, store } of active) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
  active.length = 0;
  for (const server of upstreamServers) await new Promise<void>((resolve) => server.close(() => resolve()));
  upstreamServers.length = 0;
  vi.unstubAllGlobals();
  for (const directory of directories) {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true });
  }
  directories.length = 0;
});

describe('administrator dashboard API', () => {
  it('tests draft model credentials through the admin session without saving or exposing them', async () => {
    let receivedKey = '';
    let receivedModel = '';
    const upstream = createServer(async (request, response) => {
      receivedKey = request.headers.authorization ?? '';
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      receivedModel = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string }).model;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: '连接成功' } }] }));
    });
    upstreamServers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const { base, store } = await start(false, undefined, false, randomBytes(32).toString('base64url'));
    const path = `${base}/admin/api/provider-config/test`;
    const body = JSON.stringify({ kind: 'llm', llmBaseUrl: upstreamUrl, llmModel: 'draft-model',
      visionModel: '', llmKey: 'draft-secret-key', xfyunAppId: '', xfyunAccessKeyId: '',
      xfyunAccessKeySecret: '' });
    expect((await fetch(path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body })).status).toBe(401);
    const login = await fetch(`${base}/admin/api/login`, { method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect((await fetch(path, { method: 'POST', headers: { Cookie: cookie, Origin: 'http://wrong.example',
      'Content-Type': 'application/json' }, body })).status).toBe(403);
    const response = await fetch(path, { method: 'POST', headers: { Cookie: cookie, Origin: base,
      'Content-Type': 'application/json' }, body });
    expect(response.status).toBe(200);
    const visible = await response.text();
    expect(JSON.parse(visible)).toMatchObject({ ok: true, message: '模型连接成功，已收到回答' });
    expect(visible).not.toContain('draft-secret-key');
    expect(receivedKey).toBe('Bearer draft-secret-key');
    expect(receivedModel).toBe('draft-model');
    expect(store.db.prepare('SELECT 1 FROM provider_config WHERE id = 1').get()).toBeUndefined();
  });

  it('saves provider credentials only through the admin session without returning secrets', async () => {
    const { base, store } = await start(false, undefined, false, randomBytes(32).toString('base64url'));
    const path = `${base}/admin/api/provider-config`;
    const login = await fetch(`${base}/admin/api/login`, { method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const account = store.issueDevToken('provider-customer');
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { Authorization: `Bearer ${account.token}` } })).status).toBe(401);
    const before = await (await fetch(path, { headers: { Cookie: cookie } })).json() as { canEdit: boolean; hasLlmKey: boolean };
    expect(before).toMatchObject({ canEdit: true, hasLlmKey: false });
    const values = { llmBaseUrl: 'https://model.example.com/v1', llmModel: 'test-chat', visionModel: 'test-vision',
      llmKey: 'test-llm-secret', xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-access',
      xfyunAccessKeySecret: 'test-asr-secret' };
    const put = (body: object, origin = base) => fetch(path, { method: 'PUT',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await put(values, 'http://wrong.example')).status).toBe(403);
    expect((await put({ ...values, llmBaseUrl: 'http://model.example.com/v1' })).status).toBe(400);
    const saved = await put(values);
    expect(saved.status).toBe(200);
    const visible = await saved.text();
    expect(visible).not.toContain(values.llmKey);
    expect(visible).not.toContain(values.xfyunAccessKeySecret);
    expect(JSON.parse(visible)).toMatchObject({ llmConfigured: true, asrConfigured: true,
      hasLlmKey: true, hasXfyunAccessKeySecret: true });
    const row = store.db.prepare('SELECT payload FROM provider_config WHERE id = 1').get() as { payload: string };
    expect(row.payload).not.toContain(values.llmKey);
    expect(row.payload).not.toContain(values.xfyunAccessKeySecret);
    const me = await (await fetch(`${base}/v1/me`, { headers: { Authorization: `Bearer ${account.token}` } })).json() as
      { capabilities: { asr: boolean; llm: boolean } };
    expect(me.capabilities).toEqual({ asr: true, llm: true });
    const retained = await (await put({ ...values, llmKey: '', xfyunAccessKeySecret: '' })).json() as
      { hasLlmKey: boolean; hasXfyunAccessKeySecret: boolean };
    expect(retained).toMatchObject({ hasLlmKey: true, hasXfyunAccessKeySecret: true });
    const cleared = await (await put({ ...values, llmKey: null })).json() as { hasLlmKey: boolean };
    expect(cleared.hasLlmKey).toBe(false);
  });

  it('isolates login failure limits by trusted proxy IP but ignores untrusted headers', async () => {
    const proxied = await start(false, undefined, true);
    const login = (base: string, address: string, username: string) => fetch(`${base}/admin/api/login`, {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-Real-IP': address },
      body: JSON.stringify({ username, password: 'correct-horse-42' }),
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await login(proxied.base, '203.0.113.10', 'wrong-user')).status).toBe(401);
    }
    expect((await login(proxied.base, '203.0.113.10', 'owner')).status).toBe(429);
    expect((await login(proxied.base, '203.0.113.11', 'owner')).status).toBe(200);

    const direct = await start();
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await login(direct.base, `203.0.113.${attempt + 1}`, 'wrong-user')).status).toBe(401);
    }
    expect((await login(direct.base, '203.0.113.99', 'owner')).status).toBe(429);
  });

  it('stores salted password hashes and uses separate admin sessions', async () => {
    const hash = createPasswordHash('correct-horse-42');
    expect(isPasswordHash(hash)).toBe(true);
    expect(isPasswordHash('scrypt:invalid:hash')).toBe(false);
    expect(hash).not.toContain('correct-horse-42');
    expect(verifyPassword('correct-horse-42', hash)).toBe(true);
    expect(verifyPassword('wrong-password', hash)).toBe(false);
    const { base, store } = await start();
    const customer = store.issueDevToken('customer');
    const policy = { version: '2026-10-26', termsUrl: 'https://coach.example.com/terms',
      privacyUrl: 'https://coach.example.com/privacy', refundUrl: 'https://coach.example.com/refunds' };
    const order = store.createOrder(customer.account.id, 30, 990, Date.now(), policy);
    store.creditPaidOrder(order.id, 990);
    expect((await fetch(`${base}/admin/api/users`)).status).toBe(401);
    expect((await fetch(`${base}/admin/api/users`, { headers: { Authorization: `Bearer ${customer.token}` } })).status).toBe(401);
    expect((await fetch(`${base}/admin/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) })).status).toBe(403);
    const login = await fetch(`${base}/admin/api/login`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect(cookie).toMatch(/^coach_admin=/);
    const headers = { Cookie: cookie };
    const status = await (await fetch(`${base}/admin/api/me`, { headers })).json() as {
      payConfigured: boolean; salesUnavailableReason: string
    };
    expect(status.payConfigured).toBe(false);
    expect(status.salesUnavailableReason).toContain('微信支付');
    const list = await (await fetch(`${base}/admin/api/users`, { headers })).json() as { items: { id: string; balanceSeconds: number; openidMasked: string }[] };
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ id: customer.account.id, balanceSeconds: 1800 });
    expect(list.items[0].openidMasked).not.toContain('dev:customer');
    const details = await (await fetch(`${base}/admin/api/users/${customer.account.id}/ledger`, { headers })).json() as { items: { seconds: number }[] };
    expect(details.items[0].seconds).toBe(1800);
    const orders = await (await fetch(`${base}/admin/api/users/${customer.account.id}/orders`, { headers })).json() as {
      items: { status: string; policyVersion: string; policyAcceptedAt: number }[]
    };
    expect(orders.items[0]).toMatchObject({ status: 'paid', policyVersion: policy.version,
      policyAcceptedAt: expect.any(Number) });
    const operations = await (await fetch(`${base}/admin/api/operations`, { headers })).json() as { pendingOrders: number; pendingRefunds: number; auditFindings: number };
    expect(operations).toMatchObject({ pendingOrders: 0, pendingRefunds: 0, auditFindings: 0 });
    expect((await fetch(`${base}/admin/api/orders/${order.id}/refund`, { method: 'POST',
      headers: { ...headers, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '用户申请退款' }) })).status).toBe(503);
    expect(store.getAccount(customer.account.id).balanceSeconds).toBe(1800);
    expect((await fetch(`${base}/admin/api/logout`, { method: 'POST', headers: { ...headers, Origin: base } })).status).toBe(200);
    expect((await fetch(`${base}/admin/api/users`, { headers })).status).toBe(401);
  });

  it('paginates users and rejects invalid cursors', async () => {
    const { base, store } = await start();
    for (const name of ['one', 'two', 'three']) store.issueDevToken(name);
    const login = await fetch(`${base}/admin/api/login`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) });
    const headers = { Cookie: login.headers.get('set-cookie')!.split(';')[0] };
    const first = await (await fetch(`${base}/admin/api/users?limit=2`, { headers })).json() as { items: { id: string }[]; nextCursor: string };
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const next = await (await fetch(`${base}/admin/api/users?limit=2&cursor=${first.nextCursor}`, { headers })).json() as { items: { id: string }[] };
    expect(next.items).toHaveLength(1);
    expect(new Set([...first.items, ...next.items].map((item) => item.id)).size).toBe(3);
    expect((await fetch(`${base}/admin/api/users?cursor=not-a-cursor`, { headers })).status).toBe(400);
  });

  it('reserves refundable minutes once and exposes the pending refund to administrators', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'coach-admin-refund-'));
    directories.push(directory);
    const merchant = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const platform = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const merchantKey = join(directory, 'merchant.pem');
    const verifier = join(directory, 'platform.pem');
    writeFileSync(merchantKey, merchant.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    writeFileSync(verifier, platform.publicKey.export({ type: 'spki', format: 'pem' }));
    const { base, store } = await start(false, { merchantKey, verifier });
    const customer = store.issueDevToken('refund-customer');
    const order = store.createOrder(customer.account.id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    const login = await fetch(`${base}/admin/api/login`, { method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'correct-horse-42' }) });
    const headers = { Origin: base, Cookie: login.headers.get('set-cookie')!.split(';')[0], 'Content-Type': 'application/json' };
    const actualFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
      if (!String(input).startsWith('https://api.mch.weixin.qq.com/')) return actualFetch(input, options);
      const request = JSON.parse(options!.body as string) as { out_refund_no: string; out_trade_no: string };
      const raw = JSON.stringify({ status: 'PROCESSING', out_refund_no: request.out_refund_no,
        out_trade_no: request.out_trade_no, amount: { refund: 990, total: 990 } });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const nonce = 'refund-nonce';
      const signature = sign('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`),
        platform.privateKey).toString('base64');
      return new Response(raw, { status: 200, headers: { 'Wechatpay-Serial': 'platform-serial',
        'Wechatpay-Timestamp': timestamp, 'Wechatpay-Nonce': nonce, 'Wechatpay-Signature': signature } });
    }));
    const refundUrl = `${base}/admin/api/orders/${order.id}/refund`;
    const request = { method: 'POST', headers, body: JSON.stringify({ reason: '用户申请退款' }) };
    const response = await actualFetch(refundUrl, request);
    expect(response.status).toBe(202);
    expect((await response.json() as { refund: { status: string; requestedBy: string } }).refund)
      .toMatchObject({ status: 'pending', requestedBy: 'owner' });
    expect(store.getAccount(customer.account.id).balanceSeconds).toBe(0);
    expect((await actualFetch(refundUrl, request)).status).toBe(409);
    const records = await (await actualFetch(`${base}/admin/api/users/${customer.account.id}/orders`, { headers }))
      .json() as { items: { refundStatus: string; refundReason: string; refundRequestedBy: string }[] };
    expect(records.items[0]).toMatchObject({ refundStatus: 'pending',
      refundReason: '用户申请退款', refundRequestedBy: 'owner' });
    expect(store.operationalCounts().pendingRefunds).toBe(1);
  });
});

describe('local development authentication', () => {
  it('creates isolated test accounts and credits a traceable test order only when enabled', async () => {
    const { base } = await start(true);
    const login = await fetch(`${base}/dev/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'tester-1' }) });
    expect(login.status).toBe(200);
    const result = await login.json() as { token: string; account: { id: string; balanceSeconds: number } };
    const credit = await fetch(`${base}/dev/credit`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${result.token}` },
      body: JSON.stringify({ minutes: 30 }) });
    expect(credit.status).toBe(200);
    const updated = await credit.json() as { account: { balanceSeconds: number } };
    expect(updated.account.balanceSeconds).toBe(1800);
    const { base: disabled } = await start(false);
    expect((await fetch(`${disabled}/dev/login`, { method: 'POST' })).status).toBe(404);
  });
});
