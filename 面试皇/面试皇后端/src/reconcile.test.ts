import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createBillingServer } from './index';
import { BillingStore } from './store';

const directories: string[] = [];
const resources: { server: Server; store: BillingStore }[] = [];

function paymentFixture(plans: { id: string; minutes: number; amountFen: number }[] =
  [{ id: 'minutes-30', minutes: 30, amountFen: 990 }]) {
  const directory = mkdtempSync(join(tmpdir(), 'coach-reconcile-'));
  directories.push(directory);
  const merchant = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platform = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const merchantKey = join(directory, 'merchant.pem');
  const platformKey = join(directory, 'platform.pem');
  writeFileSync(merchantKey, merchant.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(platformKey, platform.publicKey.export({ type: 'spki', format: 'pem' }));
  const config = { publicUrl: 'https://coach.example.com', openAppId: 'wx-app', openAppSecret: 'wx-secret',
    payAppId: 'pay-app', merchantId: 'merchant-1', merchantSerial: 'merchant-serial',
    merchantPrivateKeyPath: merchantKey, platformVerifierPath: platformKey,
    platformVerifierSerial: 'platform-serial', plans, salesPaused: false,
    llmBaseUrl: 'https://model.example.com/v1', llmModel: 'test-model', llmKey: 'test-key',
    xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-access-key', xfyunAccessKeySecret: 'test-secret',
    policyVersion: '2026-10-26', termsUrl: 'https://coach.example.com/terms',
    privacyUrl: 'https://coach.example.com/privacy', refundUrl: 'https://coach.example.com/refunds' };
  return { config, platform };
}

function signedResponse(body: object, platform: ReturnType<typeof generateKeyPairSync>): Response {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'audit-nonce';
  const signature = sign('RSA-SHA256', Buffer.from(`${timestamp}\n${nonce}\n${raw}\n`),
    platform.privateKey).toString('base64');
  return new Response(raw, { status: 200, headers: { 'Wechatpay-Serial': 'platform-serial',
    'Wechatpay-Timestamp': timestamp, 'Wechatpay-Nonce': nonce, 'Wechatpay-Signature': signature } });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const { server, store } of resources) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
  resources.length = 0;
  for (const directory of directories) {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true });
  }
  directories.length = 0;
});

it('audits a paid order against a signed WeChat response and surfaces a discrepancy', async () => {
  const { config, platform } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('audit-user');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.creditPaidOrder(order.id, 990);
  const refundedOrder = store.createOrder(customer.account.id, 30, 990);
  store.creditPaidOrder(refundedOrder.id, 990);
  const refund = store.reserveRefund(refundedOrder.id, '用户申请退款');
  store.settleRefund(refund.id, 'success');
  const { server, reconcile } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    return signedResponse(String(input).includes('/v3/refund/domestic/refunds/')
      ? { status: 'SUCCESS', out_refund_no: refund.id, out_trade_no: refund.orderId,
        amount: { refund: 990, total: 990 } }
      : { trade_state: 'REFUND', amount: { total: 990 },
        appid: config.payAppId, mchid: config.merchantId, out_trade_no: order.id }, platform);
  }));

  await reconcile();
  expect(store.openPaymentAudits()).toMatchObject([{ orderId: order.id,
    localStatus: 'paid', providerStatus: 'REFUND' }]);
  expect(store.openPaymentAudits()).toHaveLength(1);
});

it('reconciles a payment after Native order creation times out', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { config, platform } = paymentFixture([{ id: 'minutes-30', minutes: 30, amountFen: 990 }]);
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('ambiguous-order');
  const { server, reconcile } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).includes('/v3/pay/transactions/native')) throw new Error('connection timed out');
    const orderId = new URL(String(input)).pathname.split('/').at(-1)!;
    return signedResponse({ trade_state: 'SUCCESS', amount: { total: 990 }, appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: orderId }, platform);
  }));

  const catalog = await (await actualFetch(`${base}/v1/plans`)).json() as { purchasePolicy: { digest: string } };

  const failed = await actualFetch(`${base}/v1/orders`, { method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30', expectedMinutes: 30, expectedAmountFen: 990,
      acceptedPolicyVersion: config.policyVersion, acceptedPolicyDigest: catalog.purchasePolicy.digest }) });
  expect(failed.status).toBe(503);
  const pending = store.pendingOrders().items;
  expect(pending).toHaveLength(1);
  expect(pending[0].status).toBe('pending');
  expect((await failed.json() as { error: string }).error).toContain(pending[0].id);
  expect(warning).toHaveBeenCalledWith('Native payment creation needs reconciliation:', pending[0].id, expect.any(Error));
  await reconcile();
  expect(store.getOrder(pending[0].id)?.status).toBe('paid');
  expect(store.getAccount(customer.account.id).balanceSeconds).toBe(1800);
});

it('waits for an aborted payment query before completing reconciliation shutdown', async () => {
  const { config } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('shutdown-reconcile');
  const order = store.createOrder(customer.account.id, 30, 990);
  const { server, reconcile, stopReconciliation } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let started!: () => void;
  const queryStarted = new Promise<void>((resolve) => { started = resolve; });
  let rejectQuery!: (reason: unknown) => void;
  let signal: AbortSignal | undefined;
  const providerFetch = vi.fn((_input: string | URL | Request, options?: RequestInit) => {
    signal = options?.signal ?? undefined;
    const result = new Promise<Response>((_resolve, reject) => { rejectQuery = reject; });
    started();
    return result;
  });
  vi.stubGlobal('fetch', providerFetch);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const running = reconcile();
  await queryStarted;
  let shutdownComplete = false;
  const stopping = stopReconciliation().then(() => { shutdownComplete = true; });
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  expect(shutdownComplete).toBe(false);
  rejectQuery(new DOMException('stopped', 'AbortError'));
  await Promise.all([running, stopping]);
  expect(shutdownComplete).toBe(true);
  expect(store.getOrder(order.id)?.status).toBe('pending');
  await reconcile();
  expect(providerFetch).toHaveBeenCalledTimes(1);
});

it('drains an HTTP handler after its client disconnects during a payment query', async () => {
  const { config } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('disconnected-poll');
  const order = store.createOrder(customer.account.id, 30, 990);
  const { server, stopReconciliation, drainRequests } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let started!: () => void;
  const queryStarted = new Promise<void>((resolve) => { started = resolve; });
  let rejectQuery!: (reason: unknown) => void;
  vi.stubGlobal('fetch', vi.fn(() => {
    const result = new Promise<Response>((_resolve, reject) => { rejectQuery = reject; });
    started();
    return result;
  }));

  const clientAbort = new AbortController();
  const client = actualFetch(`${base}/v1/orders/${order.id}`, {
    headers: { Authorization: `Bearer ${customer.token}` }, signal: clientAbort.signal,
  }).catch(() => undefined);
  await queryStarted;
  clientAbort.abort();
  await client;
  let drained = false;
  const draining = drainRequests().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  const stopping = stopReconciliation();
  rejectQuery(new DOMException('stopped', 'AbortError'));
  await Promise.all([draining, stopping]);
  expect(drained).toBe(true);
  expect(store.getOrder(order.id)?.status).toBe('pending');
});

it('coalesces concurrent order polls and spaces out WeChat queries', async () => {
  const { config, platform } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('poll-user');
  const order = store.createOrder(customer.account.id, 30, 990);
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let providerQueries = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    providerQueries++;
    return signedResponse({ trade_state: 'NOTPAY', appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: order.id }, platform);
  }));
  const poll = () => actualFetch(`${base}/v1/orders/${order.id}`, {
    headers: { Authorization: `Bearer ${customer.token}` },
  });
  const [first, second] = await Promise.all([poll(), poll()]);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(providerQueries).toBe(1);
  expect((await poll()).status).toBe(200);
  expect(providerQueries).toBe(1);
  now += 5_001;
  expect((await poll()).status).toBe(200);
  expect(providerQueries).toBe(2);
});

it('closes missing orders without a QR and flags issued QRs for review', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { config, platform } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('missing-order');
  const now = Date.now();
  const order = store.createOrder(customer.account.id, 30, 990, now);
  const issued = store.createOrder(customer.account.id, 30, 990, now);
  store.setOrderCodeUrl(issued.id, 'weixin://pay/issued');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let clock = now;
  let code = 'UNRELATED_ERROR';
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code }), { status: 404 })));
  const poll = (id = order.id) => actualFetch(`${base}/v1/orders/${id}`, {
    headers: { Authorization: `Bearer ${customer.token}` },
  });

  expect((await poll()).status).toBe(500);
  expect(store.getOrder(order.id)?.status).toBe('pending');
  code = 'RESOURCE_NOT_EXISTS';
  clock += 5_001;
  expect((await (await poll()).json() as { order: { status: string } }).order.status).toBe('pending');
  clock += 5 * 60 * 1000;
  expect((await (await poll()).json() as { order: { status: string } }).order.status).toBe('closed');
  expect(store.getAccount(customer.account.id).balanceSeconds).toBe(0);
  clock += 2 * 60 * 60 * 1000;
  expect((await (await poll(issued.id)).json() as { order: { status: string } }).order.status).toBe('pending');
  expect(store.openPaymentAudits()).toMatchObject([{ orderId: issued.id, providerStatus: 'ORDER_NOT_EXIST' }]);
  vi.stubGlobal('fetch', vi.fn(async () => signedResponse({ trade_state: 'NOTPAY', appid: config.payAppId,
    mchid: config.merchantId, out_trade_no: issued.id }, platform)));
  clock += 5_001;
  expect((await poll(issued.id)).status).toBe(200);
  expect(store.openPaymentAudits()).toEqual([]);
});

it('lets only the owner list orders and resume a pending payment QR', async () => {
  const { config, platform } = paymentFixture([{ id: 'minutes-30', minutes: 30, amountFen: 990 }]);
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('payment-owner');
  const other = store.issueDevToken('payment-other');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).includes('/v3/pay/transactions/native')) {
      return signedResponse({ code_url: 'weixin://pay/recoverable' }, platform);
    }
    const orderId = new URL(String(input)).pathname.split('/').at(-1)!;
    return signedResponse({ trade_state: 'NOTPAY', appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: orderId }, platform);
  }));
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const catalog = await (await actualFetch(`${base}/v1/plans`)).json() as {
    salesAvailable: boolean; purchasePolicy: { digest: string }
  };
  expect(catalog.salesAvailable).toBe(true);
  const unaccepted = await actualFetch(`${base}/v1/orders`, { method: 'POST',
    headers: { ...auth(customer.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30', expectedMinutes: 30, expectedAmountFen: 990 }) });
  expect(unaccepted.status).toBe(409);
  const created = await actualFetch(`${base}/v1/orders`, { method: 'POST',
    headers: { ...auth(customer.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30', expectedMinutes: 30, expectedAmountFen: 990,
      acceptedPolicyVersion: config.policyVersion, acceptedPolicyDigest: catalog.purchasePolicy.digest }) });
  expect(created.status).toBe(201);
  const order = await created.json() as { orderId: string; qrDataUrl: string };
  expect(order.qrDataUrl).toMatch(/^data:image\/png;base64,/);
  expect(store.db.prepare('SELECT version, terms_url, privacy_url, refund_url, accepted_at FROM order_policy_acceptances WHERE order_id = ?')
    .get(order.orderId)).toMatchObject({ version: config.policyVersion, terms_url: config.termsUrl,
      privacy_url: config.privacyUrl, refund_url: config.refundUrl, accepted_at: expect.any(Number) });

  const list = await actualFetch(`${base}/v1/orders`, { headers: auth(customer.token) });
  expect(list.status).toBe(200);
  expect((await list.json() as { items: { id: string; canResumePayment: boolean }[] }).items)
    .toMatchObject([{ id: order.orderId, canResumePayment: true }]);
  const resumed = await actualFetch(`${base}/v1/orders/${order.orderId}/qr`, { headers: auth(customer.token) });
  expect(resumed.status).toBe(200);
  expect((await resumed.json() as { qrDataUrl: string }).qrDataUrl).toBe(order.qrDataUrl);
  expect((await actualFetch(`${base}/v1/orders`, { headers: auth(other.token) }).then((response) => response.json()) as
    { items: unknown[] }).items).toEqual([]);
  expect((await actualFetch(`${base}/v1/orders/${order.orderId}/qr`, { headers: auth(other.token) })).status).toBe(404);

  store.creditPaidOrder(order.orderId, 990);
  expect((await actualFetch(`${base}/v1/orders/${order.orderId}/qr`, { headers: auth(customer.token) })).status).toBe(409);
});

it('rejects stale policy links and changed plan prices before creating an order', async () => {
  const { config } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('stale-catalog');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const catalog = await (await fetch(`${base}/v1/plans`)).json() as {
    purchasePolicy: { version: string; digest: string }
  };
  const input = { planId: 'minutes-30', expectedMinutes: 30, expectedAmountFen: 990,
    acceptedPolicyVersion: catalog.purchasePolicy.version, acceptedPolicyDigest: catalog.purchasePolicy.digest };
  const post = () => fetch(`${base}/v1/orders`, { method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input) });
  config.termsUrl = 'https://coach.example.com/terms-updated';
  expect((await post()).status).toBe(409);
  config.termsUrl = 'https://coach.example.com/terms';
  config.plans[0].amountFen = 1090;
  expect((await post()).status).toBe(409);
  expect(store.db.prepare('SELECT count(*) AS count FROM orders').get()).toEqual({ count: 0 });
});

it('pauses purchases until legal documents and their version are configured', async () => {
  const { config } = paymentFixture();
  config.policyVersion = '';
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('policy-missing');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const catalog = await (await fetch(`${base}/v1/plans`)).json() as { salesAvailable: boolean; salesUnavailableReason: string };
  expect(catalog.salesAvailable).toBe(false);
  expect(catalog.salesUnavailableReason).toContain('用户协议');
  const response = await fetch(`${base}/v1/orders`, { method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30', acceptedPolicyVersion: '2026-10-26' }) });
  expect(response.status).toBe(503);
  expect(store.db.prepare('SELECT count(*) AS count FROM orders').get()).toEqual({ count: 0 });
});

it('requires a public HTTPS callback domain before offering paid plans', async () => {
  const { config } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('local-callback');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const catalog = () => fetch(`${base}/v1/plans`).then((response) => response.json()) as Promise<{
    salesAvailable: boolean; salesUnavailableReason: string
  }>;
  for (const address of ['http://127.0.0.1:8787', 'https://localhost:8787',
    'https://192.168.1.2', 'https://localhost.']) {
    config.publicUrl = address;
    expect(await catalog()).toMatchObject({ salesAvailable: false,
      salesUnavailableReason: '正式购买需要公网 HTTPS 回调域名' });
  }
  const blocked = await fetch(`${base}/v1/orders`, { method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30' }) });
  expect(blocked.status).toBe(503);
  expect(store.db.prepare('SELECT count(*) AS count FROM orders').get()).toEqual({ count: 0 });
  config.publicUrl = 'https://coach.example.com';
  expect((await catalog()).salesAvailable).toBe(true);
  config.termsUrl = 'https://localhost/terms';
  expect(await catalog()).toMatchObject({ salesAvailable: false,
    salesUnavailableReason: '用户协议、隐私政策或退款说明尚未配置' });
  config.termsUrl = 'https://coach.example.com/terms';
  expect((await catalog()).salesAvailable).toBe(true);
});

it('requires login and at least one plan before advertising purchases', async () => {
  const { config } = paymentFixture([]);
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('no-plan');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const catalog = () => fetch(`${base}/v1/plans`).then((response) => response.json()) as Promise<{
    salesAvailable: boolean; salesUnavailableReason: string
  }>;
  expect(await catalog()).toMatchObject({ salesAvailable: false, salesUnavailableReason: '面试时长套餐尚未配置' });
  const created = await fetch(`${base}/v1/orders`, { method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30' }) });
  expect(created.status).toBe(503);
  config.plans.push({ id: 'minutes-30', minutes: 30, amountFen: 990 });
  config.openAppId = '';
  // Email accounts can buy Native payment packages independently of WeChat OAuth.
  expect(await catalog()).toMatchObject({ salesAvailable: true, auth: { emailLogin: true, wechatLogin: false } });
  Object.assign(config, { emailAuthEnabled: false });
  expect(await catalog()).toMatchObject({ salesAvailable: false, salesUnavailableReason: '用户登录服务尚未配置' });
});

it.each(['model', 'speech', 'paused'] as const)('stops new sales for %s while preserving old orders', async (missing) => {
  const { config, platform } = paymentFixture([{ id: 'minutes-30', minutes: 30, amountFen: 990 }]);
  if (missing === 'model') config.llmKey = '';
  else if (missing === 'speech') config.xfyunAccessKeySecret = '';
  else config.salesPaused = true;
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken(`missing-${missing}`);
  const pending = store.createOrder(customer.account.id, 30, 990);
  store.setOrderCodeUrl(pending.id, 'weixin://pay/existing-order');
  const paid = store.createOrder(customer.account.id, 30, 990);
  store.creditPaidOrder(paid.id, 990);
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let closed = false;
  let closeCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/close')) {
      closeCalls++;
      closed = true;
      return new Response(null, { status: 204 });
    }
    const orderId = new URL(String(input)).pathname.split('/').at(-1)!;
    return signedResponse({ trade_state: closed ? 'CLOSED' : 'NOTPAY', appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: orderId }, platform);
  }));
  const headers = { Authorization: `Bearer ${customer.token}` };
  const catalog = await (await actualFetch(`${base}/v1/plans`)).json() as {
    payConfigured: boolean; salesAvailable: boolean; salesUnavailableReason: string
  };
  expect(catalog.payConfigured).toBe(true);
  expect(catalog.salesAvailable).toBe(false);
  expect(catalog.salesUnavailableReason).toContain(missing === 'model' ? '模型' : missing === 'speech' ? '语音' : '暂停');

  const created = await actualFetch(`${base}/v1/orders`, { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'minutes-30' }) });
  expect(created.status).toBe(503);
  const list = await (await actualFetch(`${base}/v1/orders`, { headers })).json() as {
    items: { id: string; canResumePayment: boolean }[]
  };
  expect(list.items).toHaveLength(2);
  expect(list.items.find((order) => order.id === pending.id)?.canResumePayment).toBe(false);
  expect((await actualFetch(`${base}/v1/orders/${pending.id}/qr`, { headers })).status).toBe(503);
  const pendingStatus = await (await actualFetch(`${base}/v1/orders/${pending.id}`, { headers })).json() as {
    order: { status: string }
  };
  expect(pendingStatus.order.status).toBe('closed');
  expect(closeCalls).toBe(1);
  const paidStatus = await (await actualFetch(`${base}/v1/orders/${paid.id}`, { headers })).json() as {
    account: { balanceSeconds: number }
  };
  expect(paidStatus.account.balanceSeconds).toBe(1800);
});

it('credits a payment that races with closing a paused-sale order', async () => {
  const { config, platform } = paymentFixture();
  config.llmKey = '';
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('payment-close-race');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.setOrderCodeUrl(order.id, 'weixin://pay/racing-order');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let queries = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/close')) return new Response('{"code":"ORDER_PAID"}', { status: 400 });
    queries++;
    return signedResponse({ trade_state: queries === 1 ? 'NOTPAY' : 'SUCCESS',
      amount: { total: 990 }, appid: config.payAppId, mchid: config.merchantId, out_trade_no: order.id }, platform);
  }));
  const headers = { Authorization: `Bearer ${customer.token}` };
  const result = await (await actualFetch(`${base}/v1/orders/${order.id}`, { headers })).json() as {
    order: { status: string }; account: { balanceSeconds: number }
  };
  expect(result.order.status).toBe('paid');
  expect(result.account.balanceSeconds).toBe(1800);
  expect(store.listAdminLedger(customer.account.id, 20).items.filter((entry) => entry.reference.startsWith('order:')))
    .toHaveLength(1);
});

it('keeps a paused-sale order pending when WeChat cannot confirm closure', async () => {
  const { config, platform } = paymentFixture();
  config.xfyunAccessKeySecret = '';
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('payment-close-uncertain');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.setOrderCodeUrl(order.id, 'weixin://pay/uncertain-order');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let queries = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/close')) return new Response('{"code":"SYSTEMERROR"}', { status: 503 });
    queries++;
    return signedResponse({ trade_state: 'NOTPAY', appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: order.id }, platform);
  }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const result = await actualFetch(`${base}/v1/orders/${order.id}`, {
    headers: { Authorization: `Bearer ${customer.token}` },
  });
  expect(result.status).toBe(500);
  expect(queries).toBe(2);
  expect(store.getOrder(order.id)?.status).toBe('pending');
  expect(store.getAccount(customer.account.id).balanceSeconds).toBe(0);
  expect(store.openPaymentAudits()).toMatchObject([{ orderId: order.id, providerStatus: 'CLOSE_FAILED' }]);
});

it('flags a close request whose signed follow-up still reports an unpaid order', async () => {
  const { config, platform } = paymentFixture();
  config.llmKey = '';
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('payment-close-unconfirmed');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.setOrderCodeUrl(order.id, 'weixin://pay/unconfirmed-order');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let queries = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/close')) return new Response(null, { status: 204 });
    queries++;
    return signedResponse({ trade_state: 'NOTPAY', appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: order.id }, platform);
  }));
  const response = await actualFetch(`${base}/v1/orders/${order.id}`, {
    headers: { Authorization: `Bearer ${customer.token}` },
  });
  expect(response.status).toBe(200);
  expect(queries).toBe(2);
  expect(store.getOrder(order.id)?.status).toBe('pending');
  expect(store.openPaymentAudits()).toMatchObject([{ orderId: order.id, providerStatus: 'CLOSE_UNCONFIRMED' }]);
});

it('flags an order when the close request succeeds but the signed follow-up query fails', async () => {
  const { config, platform } = paymentFixture();
  config.llmKey = '';
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('payment-close-query-failed');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.setOrderCodeUrl(order.id, 'weixin://pay/query-failed');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  let queries = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith('/close')) return new Response(null, { status: 204 });
    if (++queries === 2) throw new Error('query connection lost');
    return signedResponse({ trade_state: 'NOTPAY', appid: config.payAppId,
      mchid: config.merchantId, out_trade_no: order.id }, platform);
  }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const response = await actualFetch(`${base}/v1/orders/${order.id}`, {
    headers: { Authorization: `Bearer ${customer.token}` },
  });
  expect(response.status).toBe(500);
  expect(store.getOrder(order.id)?.status).toBe('pending');
  expect(store.openPaymentAudits()).toMatchObject([{ orderId: order.id, providerStatus: 'CLOSE_UNCONFIRMED' }]);
});

it('defers closing an order while WeChat reports that the customer is paying', async () => {
  const { config, platform } = paymentFixture();
  config.llmKey = '';
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('payment-in-progress');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.setOrderCodeUrl(order.id, 'weixin://pay/in-progress');
  const { server } = createBillingServer(store, config);
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actualFetch = globalThis.fetch;
  const providerFetch = vi.fn(async () => signedResponse({ trade_state: 'USERPAYING',
    appid: config.payAppId, mchid: config.merchantId, out_trade_no: order.id }, platform));
  vi.stubGlobal('fetch', providerFetch);
  const response = await actualFetch(`${base}/v1/orders/${order.id}`, {
    headers: { Authorization: `Bearer ${customer.token}` },
  });
  expect(response.status).toBe(200);
  expect(providerFetch).toHaveBeenCalledOnce();
  expect(store.getOrder(order.id)?.status).toBe('pending');
  expect(store.openPaymentAudits()).toMatchObject([{ orderId: order.id, providerStatus: 'CLOSE_DEFERRED' }]);
});

it('retries a missing WeChat refund with the original refund number', async () => {
  const { config, platform } = paymentFixture();
  const store = new BillingStore(':memory:');
  const customer = store.issueDevToken('refund-recovery');
  const order = store.createOrder(customer.account.id, 30, 990);
  store.creditPaidOrder(order.id, 990);
  const refund = store.reserveRefund(order.id, '用户申请退款');
  const { server, reconcile } = createBillingServer(store, config);
  resources.push({ server, store });
  let refundQueries = 0;
  let retriedNumber = '';
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const url = String(input);
    if (url.includes('/v3/refund/domestic/refunds/') && options?.method === 'GET') {
      refundQueries++;
      if (refundQueries === 1) return new Response('{"code":"UNRELATED_ERROR"}', { status: 404 });
      if (refundQueries === 2) return new Response('{"code":"RESOURCE_NOT_EXISTS"}', { status: 404 });
    }
    if (url.endsWith('/v3/refund/domestic/refunds') && options?.method === 'POST') {
      retriedNumber = (JSON.parse(options.body as string) as { out_refund_no: string }).out_refund_no;
    }
    return signedResponse({ status: 'SUCCESS', out_refund_no: refund.id, out_trade_no: order.id,
      amount: { refund: 990, total: 990 } }, platform);
  }));

  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await reconcile();
  expect(retriedNumber).toBe('');
  expect(store.getRefund(refund.id)?.status).toBe('pending');
  await reconcile();
  expect(retriedNumber).toBe(refund.id);
  expect(store.getRefund(refund.id)?.status).toBe('success');
  expect(store.getOrder(order.id)?.status).toBe('refunded');
  expect(store.getAccount(customer.account.id).balanceSeconds).toBe(0);
  expect(store.listAdminLedger(customer.account.id, 20).items.filter((item) => item.reference.startsWith('refund:'))).toHaveLength(1);
});
