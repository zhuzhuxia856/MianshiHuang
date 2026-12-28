import { afterEach, describe, expect, it } from 'vitest';
import { BillingStore } from './store';

let stores: BillingStore[] = [];
function newStore(): BillingStore {
  const store = new BillingStore(':memory:');
  stores.push(store);
  return store;
}
afterEach(() => { for (const store of stores) store.close(); stores = []; });

function loggedIn(store: BillingStore, now = 1_000): { userId: string; token: string } {
  const deviceId = store.createDevice(now);
  expect(store.createOAuthState(deviceId, 'oauth-state', now)).toBe(true);
  expect(store.completeOAuth('oauth-state', 'wx-openid-1', 'opaque-token', now)).toBe(true);
  const login = store.pollDevice(deviceId, now);
  expect(login).toEqual({ status: 'complete', token: 'opaque-token' });
  expect(store.pollDevice(deviceId, now).status).toBe('expired');
  return { userId: store.accountForToken('opaque-token', now)!.id, token: 'opaque-token' };
}

describe('billing store', () => {
  it('keeps production AppIDs and merchant identity fixed for a database', () => {
    const store = newStore();
    store.bindDeploymentIdentity('wx-open-app', 'wx-pay-app', 'merchant-1');
    store.bindDeploymentIdentity('wx-open-app', 'wx-pay-app', 'merchant-1');
    expect(() => store.bindDeploymentIdentity('other-open-app', 'wx-pay-app', 'merchant-1'))
      .toThrow('WECHAT_OPEN_APP_ID');
    expect(() => store.bindDeploymentIdentity('wx-open-app', 'other-pay-app', 'merchant-1'))
      .toThrow('WECHAT_PAY_APP_ID');
    expect(() => store.bindDeploymentIdentity('wx-open-app', 'wx-pay-app', 'other-merchant'))
      .toThrow('WECHAT_MCH_ID');
    expect(store.db.prepare('SELECT value FROM deployment_identity WHERE name = ?')
      .get('WECHAT_MCH_ID')).toEqual({ value: 'merchant-1' });
  });

  it('rejects a production identity on a local test account database', () => {
    const store = newStore();
    store.issueDevToken('tester');
    expect(() => store.bindDeploymentIdentity('wx-open-app', '', '')).toThrow('本地测试账户');
    expect(store.db.prepare('SELECT count(*) AS count FROM deployment_identity').get()).toEqual({ count: 0 });
  });

  it('binds a one-time device login to a server account', () => {
    const store = newStore();
    const { userId, token } = loggedIn(store);
    expect(store.completeOAuth('oauth-state', 'another-openid', 'other-token', 1_001)).toBe(false);
    expect(store.accountForToken(token, 1_001)?.id).toBe(userId);
    store.revokeToken(token);
    expect(store.accountForToken(token, 1_001)).toBeNull();
  });

  it('credits a verified order once and meters only active interview time', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 2, 199, 2_000);
    expect(store.creditPaidOrder(order.id, 198, 3_000)).toBeNull();
    expect(store.getAccount(userId).balanceSeconds).toBe(0);
    expect(store.creditPaidOrder(order.id, 199, 3_000)?.balanceSeconds).toBe(120);
    expect(store.creditPaidOrder(order.id, 199, 3_100)?.balanceSeconds).toBe(120);
    const { lease } = store.startLease(userId, 3_000);
    expect(lease.status).toBe('reserved');
    expect(store.getAccount(userId).balanceSeconds).toBe(120);
    store.activateLease(userId, lease.id, 4_000);
    expect(() => store.startLease(userId, 5_000)).toThrow('已有一场');
    expect(store.heartbeat(userId, lease.id, 19_500).account.balanceSeconds).toBe(105);
    expect(store.endLease(userId, lease.id, 24_000).account.balanceSeconds).toBe(100);
    expect(store.endLease(userId, lease.id, 30_000).account.balanceSeconds).toBe(100);
  });

  it('stops billing before bounded ASR finalization and never reopens model access', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 2, 199, 2_000);
    store.creditPaidOrder(order.id, 199, 3_000);
    const { lease } = store.startLease(userId, 3_000);
    store.activateLease(userId, lease.id, 4_000);
    expect(store.endLease(userId, lease.id, 8_500).account.balanceSeconds).toBe(115);
    expect(() => store.leaseForProxy(userId, lease.id, false, 9_000)).toThrow('有效的面试计时会话');
    expect(store.asrLeaseForProxy(userId, lease.id, 9_000).status).toBe('ended');
    expect(store.authorizeAsrPacket(userId, lease.id, 300_000, 9_000)).toBe(true);
    expect(store.authorizeAsrPacket(userId, lease.id, 20_000, 9_000)).toBe(true);
    expect(store.authorizeAsrPacket(userId, lease.id, 1, 9_000)).toBe(false);
    expect(store.endLease(userId, lease.id, 20_000).account.balanceSeconds).toBe(115);
    expect(() => store.asrLeaseForProxy(userId, lease.id, 98_500)).toThrow('有效的面试计时会话');
  });

  it('allows a bounded ASR tail when the paid balance runs out', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 1, 100, 2_000);
    store.creditPaidOrder(order.id, 100, 3_000);
    const { lease } = store.startLease(userId, 3_000);
    store.activateLease(userId, lease.id, 4_000);
    expect(store.heartbeat(userId, lease.id, 19_000).account.balanceSeconds).toBe(45);
    store.settleExpiredLeases(66_000);
    expect(store.heartbeat(userId, lease.id, 66_000).lease.status).toBe('ended');
    expect(store.getAccount(userId).balanceSeconds).toBe(0);
    expect(() => store.leaseForProxy(userId, lease.id, false, 66_000)).toThrow('有效的面试计时会话');
    expect(store.asrLeaseForProxy(userId, lease.id, 66_000).status).toBe('ended');
    expect(store.authorizeAsrPacket(userId, lease.id, 2_000_000, 66_000)).toBe(true);
    expect(store.authorizeAsrPacket(userId, lease.id, 1, 66_000)).toBe(false);
    store.endLease(userId, lease.id, 80_000);
    expect(() => store.asrLeaseForProxy(userId, lease.id, 154_000)).toThrow('有效的面试计时会话');
  });

  it('anchors an automatic ASR tail to the lease deadline when settlement runs late', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 2, 199, 2_000);
    store.creditPaidOrder(order.id, 199, 3_000);
    const { lease } = store.startLease(userId, 3_000);
    store.activateLease(userId, lease.id, 4_000);
    store.settleExpiredLeases(70_000);
    expect(store.getAccount(userId).balanceSeconds).toBe(75);
    expect(store.asrLeaseForProxy(userId, lease.id, 70_000).status).toBe('ended');
    expect(() => store.asrLeaseForProxy(userId, lease.id, 139_000)).toThrow('有效的面试计时会话');
  });

  it('ends stale leases at the server deadline and never makes the balance negative', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 1, 100, 2_000);
    store.creditPaidOrder(order.id, 100, 3_000);
    const { lease } = store.startLease(userId, 3_000);
    store.activateLease(userId, lease.id, 4_000);
    const expired = store.heartbeat(userId, lease.id, 60_000);
    expect(expired.lease.status).toBe('ended');
    expect(expired.account.balanceSeconds).toBe(15);
    const next = store.startLease(userId, 61_000);
    store.activateLease(userId, next.lease.id, 61_000);
    expect(store.heartbeat(userId, next.lease.id, 81_000).account.balanceSeconds).toBe(0);
    expect(store.heartbeat(userId, next.lease.id, 82_000).lease.status).toBe('ended');
    expect(() => store.startLease(userId, 83_000)).toThrow('时长不足');
  });

  it('does not charge a failed or abandoned interview setup', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 1, 100, 2_000);
    store.creditPaidOrder(order.id, 100, 3_000);
    const { lease } = store.startLease(userId, 4_000);
    expect(store.endLease(userId, lease.id, 24_000).account.balanceSeconds).toBe(60);
    const abandoned = store.startLease(userId, 30_000);
    expect(store.startLease(userId, 151_000).lease.id).not.toBe(abandoned.lease.id);
    expect(store.getAccount(userId).balanceSeconds).toBe(60);
  });

  it('limits paid interview model requests even with an active lease', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 30, 990, 2_000);
    store.creditPaidOrder(order.id, 990, 3_000);
    const { lease } = store.startLease(userId, 4_000);
    store.activateLease(userId, lease.id, 5_000);
    for (let attempt = 0; attempt < 20; attempt++) {
      store.authorizeProvider(userId, 'interview', lease.id, 6_000);
    }
    expect(() => store.authorizeProvider(userId, 'interview', lease.id, 6_000)).toThrow('过于频繁');
    expect(() => store.authorizeProvider(userId, 'interview', lease.id, 51_000)).toThrow('有效的面试计时会话');
  });

  it('pages pending orders without silently closing old payments', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const first = store.createOrder(userId, 30, 990, 1_000);
    const second = store.createOrder(userId, 60, 1890, 2_000);
    const third = store.createOrder(userId, 120, 3490, 3_000);
    const page = store.pendingOrders(2);
    expect(page.items.map((order) => order.id)).toEqual([third.id, second.id]);
    expect(store.pendingOrders(2, page.nextCursor!).items.map((order) => order.id)).toEqual([first.id]);
    store.closeOrder(second.id);
    expect(store.getOrder(second.id)?.status).toBe('closed');
    expect(store.getOrder(first.id)?.status).toBe('pending');
    expect(store.settledOrders().items).toEqual([]);
  });

  it('closes a missing order without a QR but flags an issued QR for review', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const missing = store.createOrder(userId, 30, 990, 1_000);
    const issued = store.createOrder(userId, 30, 990, 1_000);
    store.setOrderCodeUrl(issued.id, 'weixin://pay/issued');
    store.reconcileMissingPaymentOrder(missing, 1_000 + 5 * 60_000 - 1);
    expect(store.getOrder(missing.id)?.status).toBe('pending');
    store.reconcileMissingPaymentOrder(missing, 1_000 + 5 * 60_000);
    expect(store.getOrder(missing.id)?.status).toBe('closed');
    store.reconcileMissingPaymentOrder(issued, 1_000 + 5 * 60_000);
    expect(store.openPaymentAudits()).toEqual([]);
    store.reconcileMissingPaymentOrder(issued, 1_000 + 2 * 60 * 60_000);
    expect(store.getOrder(issued.id)?.status).toBe('pending');
    expect(store.openPaymentAudits()).toMatchObject([{ orderId: issued.id, providerStatus: 'ORDER_NOT_EXIST' }]);
    store.recordPaymentAudit(issued, 'NOTPAY', 1_000 + 2 * 60 * 60_000 + 1);
    expect(store.openPaymentAudits()).toEqual([]);
  });

  it('lists only the account owner’s orders and bounds payment QR recovery', () => {
    const store = newStore();
    const firstUser = store.issueDevToken('order-owner', 1_000);
    const secondUser = store.issueDevToken('other-owner', 1_000);
    const older = store.createOrder(firstUser.account.id, 30, 990, 1_000);
    const newer = store.createOrder(firstUser.account.id, 60, 1890, 2_000);
    store.createOrder(secondUser.account.id, 120, 3490, 3_000);
    store.setOrderCodeUrl(newer.id, 'weixin://pay/recoverable');
    const page = store.listUserOrders(firstUser.account.id, 1, undefined, 3_000);
    expect(page.items).toMatchObject([{ id: newer.id, canResumePayment: true, createdAt: 2_000 }]);
    expect(store.listUserOrders(firstUser.account.id, 1, page.nextCursor!, 3_000).items)
      .toMatchObject([{ id: older.id, canResumePayment: false }]);
    expect(store.listUserOrders(secondUser.account.id).items).toHaveLength(1);
    expect(store.resumablePaymentCode(secondUser.account.id, newer.id, 3_000)).toBeNull();
    expect(store.resumablePaymentCode(firstUser.account.id, newer.id, 3_000)).toBe('weixin://pay/recoverable');
    expect(store.resumablePaymentCode(firstUser.account.id, newer.id, 2_000 + 2 * 60 * 60 * 1_000)).toBeNull();
    store.creditPaidOrder(newer.id, 1890, 4_000);
    expect(store.resumablePaymentCode(firstUser.account.id, newer.id, 4_000)).toBeNull();
  });

  it('reserves unused time for a full refund and restores it only when WeChat rejects the refund', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 30, 990, 2_000);
    store.creditPaidOrder(order.id, 990, 3_000);
    const refund = store.reserveRefund(order.id, '用户申请退款', 4_000);
    expect(store.getAccount(userId).balanceSeconds).toBe(0);
    expect(() => store.reserveRefund(order.id, '重复退款', 4_001)).toThrow('已有退款申请');
    expect(store.settleRefund(refund.id, 'failed', 5_000).status).toBe('failed');
    expect(store.settleRefund(refund.id, 'failed', 5_001).status).toBe('failed');
    expect(store.getAccount(userId).balanceSeconds).toBe(1800);
    const retry = store.reserveRefund(order.id, '再次申请退款', 6_000);
    expect(store.settleRefund(retry.id, 'success', 7_000).status).toBe('success');
    expect(store.getOrder(order.id)?.status).toBe('refunded');
    expect(store.getAccount(userId).balanceSeconds).toBe(0);
    expect(() => store.reserveRefund(order.id, '再次申请', 8_000)).toThrow('只有已支付订单');
  });

  it('rejects a refund when purchased minutes have been used or an interview is open', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 1, 100, 2_000);
    store.creditPaidOrder(order.id, 100, 3_000);
    const { lease } = store.startLease(userId, 4_000);
    expect(() => store.reserveRefund(order.id, '申请退款', 5_000)).toThrow('正在面试');
    store.activateLease(userId, lease.id, 5_000);
    store.endLease(userId, lease.id, 15_000);
    expect(() => store.reserveRefund(order.id, '申请退款', 16_000)).toThrow('时长已使用');
  });

  it('records payment discrepancies for administrator review and resolves them after a matching check', () => {
    const store = newStore();
    const { userId } = loggedIn(store);
    const order = store.createOrder(userId, 30, 990, 2_000);
    store.creditPaidOrder(order.id, 990, 3_000);
    store.recordPaymentAudit(store.getOrder(order.id)!, 'REFUND', 4_000);
    expect(store.openPaymentAudits()).toMatchObject([{ orderId: order.id, userId,
      localStatus: 'paid', providerStatus: 'REFUND' }]);
    store.recordPaymentAudit(store.getOrder(order.id)!, 'SUCCESS', 5_000);
    expect(store.openPaymentAudits()).toEqual([]);
  });
});
