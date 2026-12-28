import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));
vi.mock('./storage', () => ({
  getAccountToken: () => 'a'.repeat(43),
  setAccountToken: vi.fn(),
  bindLocalDataToAccount: vi.fn(),
  legacyProfileInfo: vi.fn(() => ({ available: false, canImport: false, message: '' })),
  lockAccountStorage: vi.fn(),
  configureAccountStorage: vi.fn(),
}));

beforeEach(() => {
  vi.stubEnv('COACH_BACKEND_URL', 'http://127.0.0.1:8788');
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('paid speech routes', () => {
  it('requires an active lease before authorizing a direct interview model call', async () => {
    const leaseId = '11111111-1111-1111-1111-111111111111';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ lease: { id: leaseId, status: 'reserved', consumedSeconds: 0 },
        account: { id: 'user-1', openid: 'test', balanceSeconds: 1800 } }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { authorizeOwnModel, startBillingLease } = await import('./billingClient');
    await expect(authorizeOwnModel('interview')).rejects.toThrow('有效的面试计时会话');
    expect(fetchMock).not.toHaveBeenCalled();
    await startBillingLease('custom');
    await authorizeOwnModel('interview');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ llmProviderMode: 'custom' });
    expect(fetchMock.mock.calls[1][0].toString()).toBe('http://127.0.0.1:8788/v1/provider/own/interview');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ leaseId });
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${'a'.repeat(43)}`);
  });

  it('includes the accepted policy version in purchase requests', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ orderId: 'C12345' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const { createBillingOrder } = await import('./billingClient');
    const input = { planId: 'minutes-30', expectedMinutes: 30, expectedAmountFen: 990,
      acceptedPolicyVersion: '2026-10-26', acceptedPolicyDigest: 'a'.repeat(64) };
    await createBillingOrder(input);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(input);
  });

  it('opens only configured HTTPS purchase documents', async () => {
    const { shell } = await import('electron');
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ purchasePolicy: {
      version: '2026-10-26', digest: 'a'.repeat(64), termsUrl: 'https://coach.example.com/terms',
      privacyUrl: 'https://coach.example.com/privacy', refundUrl: 'https://coach.example.com/refunds',
    } }), { status: 200 })).mockResolvedValueOnce(new Response(JSON.stringify({ purchasePolicy: {
      version: '2026-10-26', digest: 'a'.repeat(64), termsUrl: 'http://attacker.example.com/terms',
      privacyUrl: '', refundUrl: '',
    } }), { status: 200 })).mockResolvedValueOnce(new Response(JSON.stringify({ purchasePolicy: {
      version: '2026-10-26', digest: 'b'.repeat(64), termsUrl: 'https://coach.example.com/new-terms',
      privacyUrl: '', refundUrl: '',
    } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { openPurchasePolicy } = await import('./billingClient');
    await openPurchasePolicy('terms', 'a'.repeat(64));
    expect(shell.openExternal).toHaveBeenCalledWith('https://coach.example.com/terms');
    await expect(openPurchasePolicy('terms', 'a'.repeat(64))).rejects.toThrow('地址无效');
    await expect(openPurchasePolicy('terms', 'a'.repeat(64))).rejects.toThrow('已更新');
    expect(shell.openExternal).toHaveBeenCalledTimes(1);
  });

  it('retrieves paged purchase history and a resumable QR using the account token', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ qrDataUrl: 'data:image/png;base64,abc' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { listBillingOrders, billingOrderQr } = await import('./billingClient');
    expect(await listBillingOrders('next+page')).toEqual({ items: [], nextCursor: null });
    expect(await billingOrderQr('C12345')).toEqual({ qrDataUrl: 'data:image/png;base64,abc' });
    expect(fetchMock.mock.calls[0][0].toString()).toBe('http://127.0.0.1:8788/v1/orders?cursor=next%2Bpage');
    expect(fetchMock.mock.calls[1][0].toString()).toBe('http://127.0.0.1:8788/v1/orders/C12345/qr');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${'a'.repeat(43)}`);
  });

  it('uses a separate quota-limited route for settings tests', async () => {
    const { paidAsrProxy } = await import('./billingClient');
    const test = paidAsrProxy('test');
    expect(test.url).toBe('ws://127.0.0.1:8788/v1/provider/asr-test');
    expect(test.protocols).toEqual(['coach.v1', `t.${'a'.repeat(43)}`]);
    expect(() => paidAsrProxy()).toThrow('有效的面试计时会话');
  });

  it('includes the current lease only for interview transcription', async () => {
    const leaseId = '11111111-1111-1111-1111-111111111111';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      lease: { id: leaseId, status: 'reserved', consumedSeconds: 0 },
      account: { id: 'user-1', openid: 'test', balanceSeconds: 1800 },
    }), { status: 201, headers: { 'Content-Type': 'application/json' } })));
    const { startBillingLease, paidAsrProxy } = await import('./billingClient');
    await startBillingLease();
    expect(paidAsrProxy().url).toBe(`ws://127.0.0.1:8788/v1/provider/asr?lease=${leaseId}`);
    expect(paidAsrProxy('test').url).toBe('ws://127.0.0.1:8788/v1/provider/asr-test');
  });

  it('keeps only the bounded ASR route after billing ends', async () => {
    const leaseId = '11111111-1111-1111-1111-111111111111';
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ lease: { id: leaseId, status: 'reserved', consumedSeconds: 0 },
        account: { id: 'user-1', openid: 'test', balanceSeconds: 1800 } }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ lease: { id: leaseId, status: 'ended', consumedSeconds: 5 },
        account: { id: 'user-1', openid: 'test', balanceSeconds: 1795 } }), { status: 200 })));
    const { startBillingLease, endBillingLease, paidAsrProxy, paidProviderRoute } = await import('./billingClient');
    await startBillingLease();
    await endBillingLease(leaseId);
    expect(paidAsrProxy().url).toContain(`lease=${leaseId}`);
    expect(() => paidProviderRoute('interview')).toThrow('有效的面试计时会话');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 91_000);
    expect(() => paidAsrProxy()).toThrow('有效的面试计时会话');
    vi.restoreAllMocks();
  });
});
