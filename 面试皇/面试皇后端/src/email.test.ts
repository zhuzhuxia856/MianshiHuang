import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { BillingStore } from './store';
import { createBillingServer, validateServerConfig } from './index';
import { createPasswordHash } from './adminAuth';
import { normalizeEmail } from './emailValidation';

const smtp = vi.hoisted(() => ({ send: vi.fn(), close: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail: smtp.send, close: smtp.close })) } }));
type Login = { token: string; expiresAt: number; account: { id: string; email: string; balanceSeconds: number } };
const password = 'Test account password 42';
let store: BillingStore;
let running: ReturnType<typeof createBillingServer>;
let base: string;
let cookie: string;
let config: Parameters<typeof createBillingServer>[1];

async function call(path: string, method = 'GET', body?: object, token?: string, admin = false) {
  const response = await fetch(base + path, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(admin ? { Cookie: cookie, Origin: base } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, headers: response.headers, body: await response.json() as any };
}

async function codeFor(email: string, purpose: 'register' | 'reset_password' = 'register') {
  const request = await call('/v1/auth/email/code', 'POST', { email, purpose });
  expect(request.status).toBe(202);
  const inbox = await call('/admin/api/email-dev-inbox', 'GET', undefined, undefined, true);
  const mail = inbox.body.items.find((item: { recipient: string; purpose: string }) => item.recipient === normalizeEmail(email) && item.purpose === purpose);
  expect(mail?.code).toMatch(/^\d{6}$/);
  expect(request.body.code).toBeUndefined();
  return { email, challengeId: request.body.challengeId, code: mail.code };
}
async function register(email = 'alice@example.com'): Promise<Login> {
  const input = await codeFor(email);
  const result = await call('/v1/auth/email/register', 'POST', { ...input, password, nickname: '测试学员' });
  expect(result.status).toBe(201);
  return result.body;
}

beforeEach(async () => {
  smtp.send.mockReset().mockResolvedValue({ accepted: ['admin@example.com'] });
  smtp.close.mockReset();
  store = new BillingStore(':memory:');
  config = { publicUrl: '', openAppId: '', openAppSecret: '', payAppId: '', merchantId: '', merchantSerial: '',
    merchantPrivateKeyPath: '', platformVerifierPath: '', platformVerifierSerial: '', plans: [], devAuth: true,
    emailAuthEnabled: true, providerConfigKey: randomBytes(32).toString('base64url'),
    adminUser: 'test-admin', adminPasswordHash: createPasswordHash('Test administrator password 42') };
  running = createBillingServer(store, config);
  await new Promise<void>(resolve => running.server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (running.server.address() as AddressInfo).port;
  const response = await fetch(base + '/admin/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ username: 'test-admin', password: 'Test administrator password 42' }) });
  expect(response.status).toBe(200);
  cookie = response.headers.get('set-cookie')!.split(';')[0];
  await response.json();
});
afterEach(async () => {
  running.closeProviders();
  await new Promise<void>(resolve => running.server.close(() => resolve()));
  await running.drainRequests();
  store.close();
});

describe('email account HTTP flows', () => {
  it('registers a verified stable account without inventing an OpenID and exposes it to the administrator', async () => {
    expect((await call('/v1/plans')).body).toMatchObject({ loginConfigured: false, auth: {
      emailLogin: true, emailRegister: true, emailPasswordReset: true, emailDeliveryMode: 'development',
    } });
    const result = await register(' Alice+Work@Example.com ');
    expect(result.account).toMatchObject({ email: 'alice+work@example.com', openid: null, emailVerified: true, balanceSeconds: 0, status: 'active' });
    expect(result.expiresAt).toBeGreaterThan(Date.now());
    const me = await call('/v1/me', 'GET', undefined, result.token);
    expect(me.body.account.id).toBe(result.account.id);
    expect(me.body.usage).toMatchObject({ purchasedSeconds: 0, usedSeconds: 0, interviewCount: 0, interviewCountComplete: true });
    const users = await call('/admin/api/users?q=alice%2Bwork%40example.com', 'GET', undefined, undefined, true);
    expect(users.body.items).toHaveLength(1);
    expect(users.body.items[0]).toMatchObject({ id: result.account.id, email: 'alice+work@example.com', nickname: '测试学员' });
    expect(users.body.items[0].openid).toBeUndefined();
    const stored = store.db.prepare('SELECT password_hash FROM email_credentials').get() as { password_hash: string };
    expect(stored.password_hash).toMatch(/^scrypt\$v1\$32768\$8\$3\$/);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM email_credentials').all())).not.toContain(password);
    expect((await call('/admin/api/users', 'GET', undefined, result.token)).status).toBe(401);
  });

  it('allows password login and updates last login while logout revokes only the current token', async () => {
    const first = await register();
    const second = await call('/v1/auth/email/login', 'POST', { email: 'ALICE@example.com', password });
    expect(second.status).toBe(200);
    expect(second.body.account.id).toBe(first.account.id);
    const last = second.body.account.lastLoginAt;
    expect((await call('/v1/me', 'GET', undefined, second.body.token)).body.account.lastLoginAt).toBe(last);
    expect((await call('/v1/auth/logout', 'POST', {}, second.body.token)).status).toBe(200);
    expect((await call('/v1/me', 'GET', undefined, second.body.token)).status).toBe(401);
    expect((await call('/v1/me', 'GET', undefined, first.token)).status).toBe(200);
  });

  it('resets a password once, revokes all old tokens, settles an active lease and requires login again', async () => {
    const first = await register();
    const second = await call('/v1/auth/email/login', 'POST', { email: first.account.email, password });
    await call('/dev/credit', 'POST', { minutes: 30 }, first.token);
    const now = Date.now();
    const lease = store.startLease(first.account.id, now - 15_000).lease;
    store.activateLease(first.account.id, lease.id, now - 10_000);
    const reset = { ...await codeFor(first.account.email, 'reset_password'), newPassword: 'New password after reset 43' };
    expect((await call('/v1/auth/email/reset-password', 'POST', reset)).body).toEqual({ ok: true });
    for (const token of [first.token, second.body.token]) expect((await call('/v1/me', 'GET', undefined, token)).status).toBe(401);
    expect((await call('/v1/auth/email/login', 'POST', { email: first.account.email, password })).status).toBe(401);
    const fresh = await call('/v1/auth/email/login', 'POST', { email: first.account.email, password: reset.newPassword });
    expect(fresh.status).toBe(200);
    expect(fresh.body.account.id).toBe(first.account.id);
    expect((await call('/v1/auth/email/reset-password', 'POST', reset)).status).toBe(400);
    expect(store.listAdminInterviews(first.account.id, 20).items[0]).toMatchObject({ status: 'ended', closeReason: 'password_reset' });
    expect(store.accountUsage(first.account.id).usedSeconds).toBeGreaterThanOrEqual(10);
    expect(() => store.asrLeaseForProxy(first.account.id, lease.id)).toThrow();
  });

  it('does not disclose whether an email exists in code requests or failed password login', async () => {
    const account = await register();
    const known = await call('/v1/auth/email/code', 'POST', { email: account.account.email, purpose: 'reset_password' });
    const missing = await call('/v1/auth/email/code', 'POST', { email: 'missing@example.com', purpose: 'reset_password' });
    expect(known.status).toBe(202); expect(missing.status).toBe(202);
    expect(Object.keys(known.body)).toEqual(Object.keys(missing.body));
    expect(known.body.message).toBe(missing.body.message);
    const bad = await call('/v1/auth/email/login', 'POST', { email: account.account.email, password: 'incorrect password' });
    const unknown = await call('/v1/auth/email/login', 'POST', { email: 'missing@example.com', password: 'incorrect password' });
    expect(bad.status).toBe(401); expect(unknown.body).toEqual(bad.body);
    const inbox = await call('/admin/api/email-dev-inbox', 'GET', undefined, undefined, true);
    expect(inbox.body.items.some((item: { recipient: string }) => item.recipient === 'missing@example.com')).toBe(false);
  });

  it('enforces email cooldown and attempt limits without trusting client timers', async () => {
    const input = await codeFor('limits@example.com');
    const repeated = await call('/v1/auth/email/code', 'POST', { email: input.email, purpose: 'register' });
    expect(repeated.status).toBe(429); expect(Number(repeated.headers.get('retry-after'))).toBeGreaterThan(0);
    const wrong = input.code === '000000' ? '000001' : '000000';
    for (let index = 0; index < 5; index++) expect((await call('/v1/auth/email/register', 'POST', { ...input, code: wrong, password })).status).toBe(400);
    expect((await call('/v1/auth/email/register', 'POST', { ...input, password })).body.code).toBe('CODE_INVALID_OR_EXPIRED');
    expect((store.db.prepare('SELECT attempts FROM email_challenges WHERE id=?').get(input.challengeId) as { attempts: number }).attempts).toBe(5);
  });

  it('rejects expired, cross-email and cross-purpose challenges and prevents successful-code replay', async () => {
    const input = await codeFor('purpose@example.com');
    expect((await call('/v1/auth/email/reset-password', 'POST', { ...input, newPassword: password })).status).toBe(400);
    expect((await call('/v1/auth/email/register', 'POST', { ...input, email: 'different@example.com', password })).status).toBe(400);
    store.db.prepare('UPDATE email_challenges SET expires_at=? WHERE id=?').run(Date.now() - 1, input.challengeId);
    expect((await call('/v1/auth/email/register', 'POST', { ...input, password })).status).toBe(400);
    const fresh = await codeFor('fresh@example.com');
    expect((await call('/v1/auth/email/register', 'POST', { ...fresh, password })).status).toBe(201);
    expect((await call('/v1/auth/email/register', 'POST', { ...fresh, password })).status).toBe(400);
  });

  it('creates only one account when the same valid registration is submitted concurrently', async () => {
    const input = { ...await codeFor('race@example.com'), password };
    const attempts = await Promise.all([call('/v1/auth/email/register', 'POST', input), call('/v1/auth/email/register', 'POST', input)]);
    expect(attempts.map(item => item.status).sort()).toEqual([201, 400]);
    expect(store.db.prepare('SELECT count(*) AS count FROM users').get()).toEqual({ count: 1 });
    expect(store.db.prepare('SELECT count(*) AS count FROM email_credentials').get()).toEqual({ count: 1 });
  });

  it('isolates orders, leases and accounting between two real email accounts', async () => {
    const a = await register('a@example.com');
    const b = await register('b@example.com');
    const credit = await call('/dev/credit', 'POST', { minutes: 30 }, a.token);
    expect(credit.status).toBe(200);
    expect((await call('/v1/orders/' + credit.body.orderId, 'GET', undefined, b.token)).status).toBe(404);
    const now = Date.now();
    const cancelled = store.startLease(a.account.id, now - 3000).lease;
    store.endLease(a.account.id, cancelled.id, now - 2000);
    const active = store.startLease(a.account.id, now - 1000).lease;
    store.activateLease(a.account.id, active.id, now);
    store.endLease(a.account.id, active.id, now + 10_000);
    expect(() => store.heartbeat(b.account.id, active.id, now + 10_000)).toThrow();
    expect(store.accountUsage(a.account.id)).toMatchObject({ purchasedSeconds: 0, usedSeconds: 10, interviewCount: 1 });
    expect(store.getAccount(a.account.id).balanceSeconds).toBe(1790);
    expect(store.getAccount(b.account.id).balanceSeconds).toBe(0);
    const detail = await call('/admin/api/users/' + a.account.id, 'GET', undefined, undefined, true);
    expect(detail.body.user.balanceSeconds).toBe((await call('/v1/me', 'GET', undefined, a.token)).body.account.balanceSeconds);
    const interviews = await call('/admin/api/users/' + a.account.id + '/interviews', 'GET', undefined, undefined, true);
    expect(interviews.body.items).toHaveLength(2);
    expect(interviews.body.items.find((item: { id: string }) => item.id === cancelled.id)).toMatchObject({ consumedSeconds: 0, activatedAt: null });
  });

  it('keeps purchased, used and refund amounts separate including failed refunds', async () => {
    const login = await register();
    const id = login.account.id;
    const order = store.createOrder(id, 30, 990);
    store.creditPaidOrder(order.id, 990);
    store.creditPaidOrder(order.id, 990);
    const pending = store.reserveRefund(order.id, '测试退款');
    expect(store.accountUsage(id)).toMatchObject({ purchasedSeconds: 1800, usedSeconds: 0, refundPendingSeconds: 1800, refundedSeconds: 0 });
    store.settleRefund(pending.id, 'failed');
    expect(store.accountUsage(id)).toMatchObject({ purchasedSeconds: 1800, refundPendingSeconds: 0, refundedSeconds: 0 });
    expect(store.getAccount(id).balanceSeconds).toBe(1800);
    const retry = store.reserveRefund(order.id, '重试退款');
    store.settleRefund(retry.id, 'success');
    expect(store.accountUsage(id)).toMatchObject({ purchasedSeconds: 1800, usedSeconds: 0, refundedSeconds: 1800 });
    expect(store.getAccount(id).balanceSeconds).toBe(0);
  });

  it('keeps password login available when outgoing email is disabled', async () => {
    const login = await register();
    expect((await call('/admin/api/email-config', 'PUT', { enabled: false }, undefined, true)).status).toBe(200);
    expect((await call('/v1/plans')).body.auth).toMatchObject({ emailLogin: true, emailRegister: false, emailPasswordReset: false });
    expect((await call('/v1/auth/email/login', 'POST', { email: login.account.email, password })).status).toBe(200);
    expect((await call('/v1/auth/email/code', 'POST', { email: 'other@example.com', purpose: 'register' })).status).toBe(503);
  });

  it('rejects disabled accounts and stops access through existing tokens', async () => {
    const login = await register();
    store.db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(login.account.id);
    expect((await call('/v1/auth/email/login', 'POST', { email: login.account.email, password })).body.code).toBe('ACCOUNT_DISABLED');
    expect((await call('/v1/me', 'GET', undefined, login.token)).status).toBe(403);
    expect(store.accountForToken(login.token)).toBeNull();
  });

  it('limits failed logins per email', async () => {
    await register();
    for (let index = 0; index < 5; index++) expect((await call('/v1/auth/email/login', 'POST', { email: 'alice@example.com', password: 'incorrect password' })).status).toBe(401);
    const blocked = await call('/v1/auth/email/login', 'POST', { email: 'alice@example.com', password });
    expect(blocked.status).toBe(429);
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('does not let changing forwarded IP headers bypass the real peer request limit', async () => {
    for (let index = 0; index < 11; index++) {
      const response = await fetch(base + '/v1/auth/email/code', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Real-IP': '192.0.2.' + (index + 1),
          'X-Forwarded-For': '198.51.100.' + (index + 1) },
        body: JSON.stringify({ email: 'rate-' + index + '@example.com', purpose: 'register' }) });
      expect(response.status).toBe(index < 10 ? 202 : 429);
      if (index === 10) expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
      await response.json();
    }
  });

  it('invalidates a previous challenge when a new code is requested after cooldown', async () => {
    const first = await codeFor('resend@example.com');
    store.db.prepare('UPDATE email_challenges SET created_at=created_at-61000 WHERE id=?').run(first.challengeId);
    const second = await codeFor('resend@example.com');
    expect(second.challengeId).not.toBe(first.challengeId);
    expect((await call('/v1/auth/email/register', 'POST', { ...first, password })).body.code).toBe('CODE_INVALID_OR_EXPIRED');
    expect((await call('/v1/auth/email/register', 'POST', { ...second, password })).status).toBe(201);
  });
});

describe('administrator email configuration', () => {
  it('encrypts secrets, keeps blank values unchanged, supports explicit removal, and never exposes the saved password', async () => {
    const input = { enabled: true, mode: 'smtp', host: 'smtp.example.com', port: 465, security: 'tls',
      username: 'sender@example.com', fromAddress: 'sender@example.com', password: 'sample SMTP authorization code' };
    const saved = await call('/admin/api/email-config', 'PUT', input, undefined, true);
    expect(saved.status).toBe(200); expect(saved.body.passwordConfigured).toBe(true);
    expect(saved.body.password).toBeUndefined();
    const raw = JSON.stringify(store.db.prepare('SELECT * FROM email_config').all());
    expect(raw).not.toContain(input.password); expect(raw).not.toContain(input.username);
    expect((await call('/admin/api/email-config', 'PUT', { password: '' }, undefined, true)).body.passwordConfigured).toBe(true);
    expect((await call('/admin/api/email-config', 'PUT', { clearPassword: true }, undefined, true)).body.passwordConfigured).toBe(false);
  });

  it('tests a draft through an injected SMTP transport without saving it and reports acceptance rather than delivery', async () => {
    const previous = (await call('/admin/api/email-config', 'GET', undefined, undefined, true)).body;
    const result = await call('/admin/api/email-config/test', 'POST', { recipient: 'admin@example.com',
      draft: { mode: 'smtp', enabled: true, host: 'smtp.example.com', username: 'sender@example.com',
        fromAddress: 'sender@example.com', password: 'sample authorization code' } }, undefined, true);
    expect(result.status).toBe(200); expect(result.body.delivery).toBe('accepted');
    expect(smtp.send).toHaveBeenCalledOnce();
    expect((await call('/admin/api/email-config', 'GET', undefined, undefined, true)).body).toEqual(previous);
    expect((await call('/admin/api/email-config/test', 'POST', { recipient: 'admin@example.com' }, undefined, true)).status).toBe(429);
  });

  it('sanitizes SMTP failures and does not let draft tests overwrite configuration', async () => {
    smtp.send.mockRejectedValueOnce(new Error('AUTH sample SMTP password leaked by vendor'));
    const response = await call('/admin/api/email-config/test', 'POST', { recipient: 'admin@example.com',
      draft: { mode: 'smtp', enabled: true, host: 'smtp.example.com', username: 'sender@example.com',
        fromAddress: 'sender@example.com', password: 'sample authorization code' } }, undefined, true);
    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain('leaked');
    expect(store.db.prepare('SELECT * FROM email_config').all()).toHaveLength(0);
  });

  it('requires administrator sessions and same origin for email mutations and hides the inbox from normal users', async () => {
    const user = await register();
    for (const path of ['/admin/api/email-config', '/admin/api/email-dev-inbox', '/admin/api/users']) {
      expect((await call(path)).status).toBe(401);
      expect((await call(path, 'GET', undefined, user.token)).status).toBe(401);
    }
    const attack = await fetch(base + '/admin/api/email-config', { method: 'PUT',
      headers: { Cookie: cookie, Origin: 'https://untrusted.example.com', 'Content-Type': 'application/json' }, body: '{"enabled":false}' });
    expect(attack.status).toBe(403); await attack.json();
  });

  it('validates injection-prone configuration', async () => {
    for (const input of [{ host: 'smtp.example.com\r\nAUTH PLAIN' }, { fromAddress: 'User <test@example.com>' },
      { port: 0 }, { password: '******' }, { security: 'none' }]) {
      expect((await call('/admin/api/email-config', 'PUT', input, undefined, true)).status).toBe(400);
    }
    expect(() => normalizeEmail('a@example.com,b@other.com')).toThrow();
    expect(() => normalizeEmail('a@example.com\r\nBcc: b@other.com')).toThrow();
    expect(normalizeEmail(' A.B+Tag@EXAMPLE.com ')).toBe('a.b+tag@example.com');
  });

  it('hides development capture when the listener accepts non-loopback connections', async () => {
    await new Promise<void>(resolve => running.server.close(() => resolve()));
    await new Promise<void>(resolve => running.server.listen(0, '0.0.0.0', resolve));
    base = 'http://127.0.0.1:' + (running.server.address() as AddressInfo).port;
    expect((await call('/admin/api/email-dev-inbox', 'GET', undefined, undefined, true)).status).toBe(404);
    expect((await call('/v1/auth/email/code', 'POST', { email: 'local@example.com', purpose: 'register' })).status).toBe(503);
  });

  it('supports email-only production validation while retaining merchant and development database checks', () => {
    expect(() => validateServerConfig({ ...config, devAuth: false, publicUrl: 'https://coach.example.com' })).not.toThrow();
    store.bindEnvironment(true);
    expect(() => store.bindEnvironment(false)).toThrow('数据库环境不匹配');
    expect(() => store.bindDeploymentIdentity('', 'pay-app', 'merchant')).toThrow('本地测试账户');
  });
});
