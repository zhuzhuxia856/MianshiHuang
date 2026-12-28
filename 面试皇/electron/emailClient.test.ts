import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  token: null as string | null, bind: vi.fn(), lock: vi.fn(), failStorage: false,
}));
vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));
vi.mock('./storage', () => ({
  getAccountToken: () => state.token,
  setAccountToken: (value: string | null) => { if (value && state.failStorage) throw new Error('Windows 安全存储暂不可用'); state.token = value; },
  bindLocalDataToAccount: state.bind, lockAccountStorage: state.lock,
  configureAccountStorage: vi.fn(), legacyProfileInfo: () => ({ available: false, canImport: false, message: '' }),
}));
const account = (id = 'user-a') => ({ id, openid: null, email: id + '@example.com', emailVerified: true, nickname: id, status: 'active', balanceSeconds: 120 });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const me = (id = 'user-a') => ({ account: account(id), capabilities: { llm: true, asr: true },
  usage: { purchasedSeconds: 120, usedSeconds: 0, refundedSeconds: 0, refundPendingSeconds: 0, interviewCount: 0, interviewCountComplete: true } });
const tokenA = 'a'.repeat(43);
const tokenB = 'b'.repeat(43);
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('COACH_BACKEND_URL', 'http://127.0.0.1:8792');
  state.token = null; state.failStorage = false; state.bind.mockReset().mockResolvedValue(undefined); state.lock.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('email main-process client', () => {
  it('keeps the token in secure main-process storage and returns only public account data', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ token: tokenA, account: account(), expiresAt: Date.now() + 1000 }))
      .mockResolvedValueOnce(response({ ...me(), token: 'must-not-escape', password: 'must-not-escape' }));
    vi.stubGlobal('fetch', fetch);
    const client = await import('./billingClient');
    const result = await client.authAction(() => client.loginEmailAccount({ email: 'user-a@example.com', password: 'test password 123' }));
    expect(result).toMatchObject({ ok: true, data: { account: { id: 'user-a', email: 'user-a@example.com' } } });
    expect(JSON.stringify(result)).not.toContain(tokenA);
    expect(JSON.stringify(result)).not.toContain('must-not-escape');
    expect(state.token).toBe(tokenA);
    expect(state.bind).toHaveBeenCalledWith('user-a', expect.any(Function));
    expect(fetch.mock.calls[0][1].redirect).toBe('error');
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer ' + tokenA);
  });

  it('restores a saved session after a module restart without returning its token', async () => {
    state.token = tokenA;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(me())));
    const client = await import('./billingClient');
    expect((await client.accountStatus()).account?.id).toBe('user-a');
    expect(state.token).toBe(tokenA);
  });

  it('retains credentials on network errors and reports a network error instead of a password failure', async () => {
    state.token = tokenA;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('failed to fetch')));
    const client = await import('./billingClient');
    expect(await client.authAction(client.accountStatus)).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } });
    expect(state.token).toBe(tokenA); expect(state.lock).not.toHaveBeenCalled();
  });

  it('clears an explicitly expired session, closes its profile and notifies the application', async () => {
    state.token = tokenA;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ error: '登录已过期', code: 'SESSION_EXPIRED' }, 401)));
    const client = await import('./billingClient');
    const handler = vi.fn(); client.setAccountInvalidationHandler(handler);
    expect(await client.accountStatus()).toMatchObject({ configured: true, account: null });
    expect(state.token).toBeNull(); expect(state.lock).toHaveBeenCalledOnce(); expect(handler).toHaveBeenCalledOnce();
  });

  it('passes structured throttling information through the IPC result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ error: '请稍候', code: 'RATE_LIMITED', retryAfterSeconds: 47 }, 429)));
    const client = await import('./billingClient');
    expect(await client.authAction(() => client.requestEmailCode({ email: 'a@example.com', purpose: 'register' }))).toEqual({
      ok: false, error: { code: 'RATE_LIMITED', message: '请稍候', retryAfterSeconds: 47 },
    });
  });

  it('rejects a late login response after logout and revokes the unused server token', async () => {
    let release!: (value: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }))
      .mockResolvedValue(response({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    const client = await import('./billingClient');
    const pending = client.authAction(() => client.loginEmailAccount({ email: 'a@example.com', password: 'test password 123' }));
    await client.logoutWechat();
    release(response({ token: tokenA }));
    expect(await pending).toMatchObject({ ok: false, error: { code: 'STALE_SESSION' } });
    expect(state.token).toBeNull(); expect(state.bind).not.toHaveBeenCalled();
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer ' + tokenA);
  });

  it('does not let a late 401 from A remove the newer B session', async () => {
    state.token = tokenA;
    let release!: (value: Response) => void;
    const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }))
      .mockResolvedValueOnce(response({ token: tokenB })).mockResolvedValueOnce(response(me('user-b')));
    vi.stubGlobal('fetch', fetch);
    const client = await import('./billingClient');
    const first = client.authAction(client.accountStatus);
    expect((await client.loginEmailAccount({ email: 'b@example.com', password: 'test password 123' })).account?.id).toBe('user-b');
    release(response({ error: 'old expired session', code: 'SESSION_EXPIRED' }, 401));
    expect(await first).toMatchObject({ ok: false, error: { code: 'STALE_SESSION' } });
    expect(state.token).toBe(tokenB); expect(state.lock).not.toHaveBeenCalled();
  });

  it('revokes a newly issued token if secure storage cannot save it', async () => {
    state.failStorage = true;
    const fetch = vi.fn().mockResolvedValueOnce(response({ token: tokenA })).mockResolvedValueOnce(response({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    const client = await import('./billingClient');
    expect(await client.authAction(() => client.loginEmailAccount({ email: 'a@example.com', password: 'test password 123' })))
      .toMatchObject({ ok: false, error: { message: 'Windows 安全存储暂不可用' } });
    expect(state.token).toBeNull();
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer ' + tokenA);
  });

  it('logs out locally even when the server cannot be reached', async () => {
    state.token = tokenA;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    const client = await import('./billingClient');
    await client.logoutWechat();
    expect(state.token).toBeNull(); expect(state.lock).toHaveBeenCalledOnce();
  });

  it('handles non-JSON backend responses and an older catalog without inventing email support', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('<html>proxy failure</html>', { status: 502 }))
      .mockResolvedValueOnce(response({ plans: [], loginConfigured: true, payConfigured: false })));
    const client = await import('./billingClient');
    expect(await client.authAction(() => client.requestEmailCode({ email: 'a@example.com', purpose: 'register' })))
      .toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } });
    expect((await client.billingPlans()).auth).toBeUndefined();
  });
});
