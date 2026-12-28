import { afterEach, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPasswordHash } from './adminAuth';
import { createBillingServer } from './index';
import { BillingStore } from './store';

const resources: { server: Server; store: BillingStore }[] = [];
afterEach(async () => {
  for (const resource of resources.splice(0)) {
    await new Promise<void>((resolve) => resource.server.close(() => resolve()));
    resource.store.close();
  }
});

it('serves optional benefits to authenticated users and administrators', async () => {
  const store = new BillingStore(':memory:');
  const { server } = createBillingServer(store, {
    publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
    merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [], devAuth: true,
    adminUser: 'benefits-admin', adminPasswordHash: createPasswordHash('benefit-admin-password-123'),
  });
  resources.push({ server, store });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, token?: string, body: object = {}) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  expect((await fetch(`${base}/v1/benefits`)).status).toBe(401);
  const user = await (await post('/dev/login', undefined, { name: 'benefits-http-user' })).json() as { token: string };
  const initial = await (await fetch(`${base}/v1/benefits`, { headers: { Authorization: `Bearer ${user.token}` } })).json();
  expect(initial).toMatchObject({ enabled: false, announcement: '', inviteCode: '', giftedSeconds: 0, invited: false });

  const origin = base;
  const adminLogin = await post('/admin/api/login', undefined, { username: 'benefits-admin', password: 'benefit-admin-password-123' });
  // Admin mutations use same-origin validation, so log in with an explicit browser origin.
  expect(adminLogin.status).toBe(403);
  const login = await fetch(`${base}/admin/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: 'benefits-admin', password: 'benefit-admin-password-123' }) });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const adminGet = await fetch(`${base}/admin/api/benefits`, { headers: { Cookie: cookie } });
  expect(adminGet.status).toBe(200);
  expect(await adminGet.json()).toMatchObject({ inviteRewardMinutes: 0, giftLimitMinutesPerUser: 0,
    inviteRewardSeconds: 0, giftLimitSecondsPerUser: 0 });
  const configResponse = await fetch(`${base}/admin/api/benefits`, { method: 'PUT', headers: {
    Cookie: cookie, Origin: origin, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ enabled: true, announcement: '体验活动', inviteEnabled: false,
    inviteRewardMinutes: 0, giftLimitMinutesPerUser: 10 }) });
  expect(configResponse.status).toBe(200);
  expect(await configResponse.json()).toMatchObject({ inviteRewardMinutes: 0, giftLimitMinutesPerUser: 10 });
  expect(store.getBenefitConfig()).toMatchObject({ inviteRewardSeconds: 0, giftLimitSecondsPerUser: 600 });
  const legacyConfigResponse = await fetch(`${base}/admin/api/benefits`, { method: 'PUT', headers: {
    Cookie: cookie, Origin: origin, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ enabled: true, announcement: '体验活动', inviteEnabled: false,
    inviteRewardSeconds: 0, giftLimitSecondsPerUser: 600 }) });
  expect(legacyConfigResponse.status).toBe(200);
  expect(store.getBenefitConfig()).toMatchObject({ inviteRewardSeconds: 0, giftLimitSecondsPerUser: 600 });
  const created = await fetch(`${base}/admin/api/benefits/codes`, { method: 'POST', headers: {
    Cookie: cookie, Origin: origin, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ minutes: 2, note: '测试码' }) });
  expect(created.status).toBe(201);
  const code = await created.json() as { code: string; minutes: number };
  expect(code.minutes).toBe(2);
  const legacyCodeResponse = await fetch(`${base}/admin/api/benefits/codes`, { method: 'POST', headers: {
    Cookie: cookie, Origin: origin, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ seconds: 90, note: '旧版兼容测试' }) });
  expect(legacyCodeResponse.status).toBe(201);
  expect(await legacyCodeResponse.json()).toMatchObject({ seconds: 90, minutes: 1.5 });
  const redeemed = await post('/v1/benefits/redeem', user.token, { code: code.code });
  expect(redeemed.status).toBe(200);
  expect(await redeemed.json()).toMatchObject({ enabled: true, announcement: '体验活动', giftedSeconds: 120, invited: false });
  const adminMe = await (await fetch(`${base}/admin/api/me`, { headers: { Cookie: cookie } })).json();
  expect(adminMe).toMatchObject({ benefitsSupported: true });
});
