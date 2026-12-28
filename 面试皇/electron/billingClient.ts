import { shell } from 'electron';
import type { BenefitStatus, AccountIdentity, AccountStatus, AccountUsage, AuthActionResult, BillingCatalog, BillingOrderPage, BillingOrderStatus, BillingPurchaseRequest, EmailCodeRequest, EmailCodeResponse, EmailLoginInput, EmailRegisterInput, EmailResetInput } from '../shared/contracts';
import { bindLocalDataToAccount, configureAccountStorage, getAccountToken, legacyProfileInfo, lockAccountStorage, setAccountToken } from './storage';

declare const __COACH_RELEASE_BACKEND_URL__: string;
const releaseBackendUrl = typeof __COACH_RELEASE_BACKEND_URL__ === 'string' ? __COACH_RELEASE_BACKEND_URL__ : '';
const rawBackendUrl = (process.env.COACH_BACKEND_URL?.trim() || releaseBackendUrl).replace(/\/$/, '');
const backendUrl = rawBackendUrl ? new URL(rawBackendUrl) : null;
let currentLeaseId: string | null = null;
let finalizingLeaseId: string | null = null;
let finalizingUntil = 0;
let authRevision = 0;
let onInvalidated: ((message: string) => void) | null = null;
const devices = new Map<string, number>();
if (backendUrl && backendUrl.protocol !== 'https:' && !(backendUrl.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(backendUrl.hostname))) {
  throw new Error('COACH_BACKEND_URL 必须是 HTTPS 地址');
}
if (backendUrl && (backendUrl.username || backendUrl.password || backendUrl.pathname !== '/' || backendUrl.search || backendUrl.hash)) {
  throw new Error('线上服务地址只能填写域名和端口');
}

type ServerAccount = AccountIdentity;
interface LeaseResponse { lease: { id: string; status: 'reserved' | 'active' | 'ended'; consumedSeconds: number }; account: ServerAccount }

export class BillingClientError extends Error {
  constructor(readonly code: string, message: string, readonly retryAfterSeconds?: number) { super(message); }
}

export function initializeBillingStorage(): void { configureAccountStorage(backendUrl?.origin ?? null); }
export function setAccountInvalidationHandler(handler: (message: string) => void): void { onInvalidated = handler; }

export async function authAction<T>(work: () => Promise<T>): Promise<AuthActionResult<T>> {
  try { return { ok: true, data: await work() }; }
  catch (error) {
    if (error instanceof BillingClientError) return { ok: false, error: { code: error.code, message: error.message, retryAfterSeconds: error.retryAfterSeconds } };
    return { ok: false, error: { code: 'CLIENT_ERROR', message: error instanceof Error ? error.message : '操作失败，请重试' } };
  }
}

function publicAccount(value: ServerAccount): ServerAccount {
  if (!value || typeof value.id !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(value.id) ||
    !Number.isSafeInteger(value.balanceSeconds) || value.balanceSeconds < 0) throw new BillingClientError('INVALID_RESPONSE', '账户服务返回了无效数据');
  return { id: value.id, openid: typeof value.openid === 'string' ? value.openid : null, balanceSeconds: value.balanceSeconds,
    email: value.email, emailVerified: value.emailVerified, nickname: value.nickname, status: value.status,
    createdAt: value.createdAt, lastLoginAt: value.lastLoginAt };
}

function clearLeaseState(): void { currentLeaseId = null; finalizingLeaseId = null; finalizingUntil = 0; }

async function request<T>(path: string, options: { method?: 'GET' | 'POST'; body?: object; authenticated?: boolean } = {}): Promise<T> {
  if (!backendUrl) throw new Error('线上服务尚未配置');
  const headers: Record<string, string> = { Accept: 'application/json' };
  const requestToken = options.authenticated ? getAccountToken() : null;
  const revision = authRevision;
  if (options.body) headers['Content-Type'] = 'application/json';
  if (options.authenticated) {
    const token = requestToken;
    if (!token) throw new BillingClientError('SESSION_EXPIRED', '请先登录');
    headers.Authorization = `Bearer ${token}`;
  }
  let response: Response;
  try { response = await fetch(new URL(path, backendUrl), {
    method: options.method ?? 'GET', headers, body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(12_000),
    redirect: 'error',
  }); } catch (error) {
    throw new BillingClientError(error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      error instanceof Error && error.name === 'TimeoutError' ? '服务请求超时，请稍后重试' : '无法连接账户服务，请检查网络后重试');
  }
  if (options.authenticated && (revision !== authRevision || requestToken !== getAccountToken())) throw new BillingClientError('STALE_SESSION', '账号已切换，本次请求已取消');
  const result = await response.json().catch(() => ({ error: '服务返回了无法识别的响应', code: 'INVALID_RESPONSE' })) as T & { error?: string; code?: string; retryAfterSeconds?: number };
  if (options.authenticated && (revision !== authRevision || requestToken !== getAccountToken())) throw new BillingClientError('STALE_SESSION', '账号已切换，本次请求已取消');
  if (!response.ok) {
    if (options.authenticated && (response.status === 401 || result.code === 'ACCOUNT_DISABLED')) {
      authRevision++;
      setAccountToken(null);
      clearLeaseState();
      onInvalidated?.(result.error ?? '登录已过期，请重新登录');
      lockAccountStorage();
    }
    throw new BillingClientError(result.code ?? 'HTTP_ERROR', result.error ?? `线上服务返回 ${response.status}`, result.retryAfterSeconds);
  }
  if (result.code === 'INVALID_RESPONSE') throw new BillingClientError('INVALID_RESPONSE', '服务返回了无法识别的响应');
  return result;
}

export function billingConfigured(): boolean { return Boolean(backendUrl); }

export async function accountStatus(): Promise<AccountStatus> {
  if (!backendUrl) return { configured: false, account: null };
  if (!getAccountToken()) return { configured: true, account: null };
  const revision = authRevision;
  const token = getAccountToken();
  try {
    const result = await request<{ account: ServerAccount; capabilities: { asr: boolean; llm: boolean }; usage?: AccountUsage }>('/v1/me', { authenticated: true });
    const account = publicAccount(result.account);
    await bindLocalDataToAccount(account.id, () => revision === authRevision && token === getAccountToken());
    if (revision !== authRevision || token !== getAccountToken()) throw new BillingClientError('STALE_SESSION', '登录状态已改变，请重试');
    return { configured: true, account, capabilities: result.capabilities, usage: result.usage, legacyData: legacyProfileInfo() };
  } catch (error) {
    if (!getAccountToken()) return { configured: true, account: null };
    throw error;
  }
}

export async function beginWechatLogin(): Promise<{ deviceId: string }> {
  const revision = ++authRevision;
  const result = await request<{ deviceId: string; loginUrl: string }>('/v1/auth/device', { method: 'POST' });
  if (revision !== authRevision) throw new BillingClientError('STALE_SESSION', '登录请求已取消');
  if (!backendUrl || new URL(result.loginUrl).origin !== backendUrl.origin) throw new Error('登录地址不可信');
  await shell.openExternal(result.loginUrl);
  devices.clear(); devices.set(result.deviceId, revision);
  return { deviceId: result.deviceId };
}

export async function pollWechatLogin(deviceId: string): Promise<{ status: 'pending' | 'expired' | 'complete'; account?: AccountStatus['account'] }> {
  const revision = devices.get(deviceId);
  if (revision === undefined || revision !== authRevision) return { status: 'expired' };
  const result = await request<{ status: 'pending' | 'expired' | 'complete'; token?: string }>(`/v1/auth/device/${encodeURIComponent(deviceId)}`);
  if (revision !== authRevision) { if (result.token) await revokeRemoteToken(result.token); return { status: 'expired' }; }
  if (result.status !== 'complete') return { status: result.status };
  if (!result.token) throw new Error('登录服务未返回凭证');
  devices.delete(deviceId);
  return { status: 'complete', account: (await acceptLogin(result.token, revision)).account };
}

export async function loginDevAccount(name: string): Promise<AccountStatus> {
  const revision = ++authRevision;
  const result = await request<{ token: string }>('/dev/login', { method: 'POST', body: { name } });
  return acceptLogin(result.token, revision);
}

async function revokeRemoteToken(token: string): Promise<void> {
  if (!backendUrl) return;
  await fetch(new URL('/v1/auth/logout', backendUrl), { method: 'POST', headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(5000), redirect: 'error' }).catch(() => undefined);
}

async function acceptLogin(token: string, revision: number): Promise<AccountStatus> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new BillingClientError('INVALID_RESPONSE', '登录服务未返回有效凭证');
  if (revision !== authRevision) { await revokeRemoteToken(token); throw new BillingClientError('STALE_SESSION', '登录请求已取消'); }
  try {
    setAccountToken(token);
    const status = await accountStatus();
    if (!status.account) throw new BillingClientError('SESSION_EXPIRED', '登录状态未能保存，请重新登录');
    return status;
  } catch (error) {
    if (revision === authRevision && getAccountToken() === token) { setAccountToken(null); lockAccountStorage(); }
    await revokeRemoteToken(token);
    throw error;
  }
}

export function requestEmailCode(input: EmailCodeRequest): Promise<EmailCodeResponse> {
  return request('/v1/auth/email/code', { method: 'POST', body: input });
}
export async function registerEmailAccount(input: EmailRegisterInput): Promise<AccountStatus> {
  const revision = ++authRevision;
  const result = await request<{ token: string }>('/v1/auth/email/register', { method: 'POST', body: input });
  return acceptLogin(result.token, revision);
}
export async function loginEmailAccount(input: EmailLoginInput): Promise<AccountStatus> {
  const revision = ++authRevision;
  const result = await request<{ token: string }>('/v1/auth/email/login', { method: 'POST', body: input });
  return acceptLogin(result.token, revision);
}
export function resetEmailPassword(input: EmailResetInput): Promise<{ ok: true }> {
  return request('/v1/auth/email/reset-password', { method: 'POST', body: input });
}

export async function creditDevMinutes(minutes: number): Promise<AccountStatus> {
  const result = await request<{ account: NonNullable<AccountStatus['account']> }>('/dev/credit', {
    method: 'POST', body: { minutes }, authenticated: true,
  });
  return { configured: true, account: result.account };
}

export async function logoutWechat(): Promise<void> {
  authRevision++;
  devices.clear();
  const token = getAccountToken();
  setAccountToken(null); clearLeaseState(); lockAccountStorage();
  if (token) await revokeRemoteToken(token);
}

export function paidProviderRoute(purpose: 'interview' | 'prep' | 'test'): { url: string; headers: Record<string, string> } {
  if (!backendUrl) throw new Error('线上服务尚未配置');
  const token = getAccountToken();
  if (!token) throw new Error('请先登录');
  if (purpose === 'interview' && !currentLeaseId) throw new Error('当前没有有效的面试计时会话');
  return { url: new URL(`/v1/provider/chat/${purpose}`, backendUrl).toString(),
    headers: { Authorization: `Bearer ${token}`, ...(currentLeaseId && purpose === 'interview' ? { 'X-Coach-Lease': currentLeaseId } : {}) } };
}

export async function authorizeOwnModel(purpose: 'interview' | 'prep' | 'test'): Promise<void> {
  if (!backendUrl) return;
  if (purpose === 'interview' && !currentLeaseId) throw new Error('当前没有有效的面试计时会话');
  await request(`/v1/provider/own/${purpose}`, {
    method: 'POST', authenticated: true,
    body: purpose === 'interview' ? { leaseId: currentLeaseId } : {},
  });
}

export function paidAsrProxy(purpose: 'interview' | 'test' = 'interview'): { url: string; protocols: string[] } {
  const leaseId = currentLeaseId ?? (Date.now() < finalizingUntil ? finalizingLeaseId : null);
  if (!backendUrl || (purpose === 'interview' && !leaseId)) throw new Error('当前没有有效的面试计时会话');
  const token = getAccountToken();
  if (!token) throw new Error('请先登录');
  const url = new URL(purpose === 'test' ? '/v1/provider/asr-test' : '/v1/provider/asr', backendUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (purpose === 'interview') url.searchParams.set('lease', leaseId!);
  return { url: url.toString(), protocols: ['coach.v1', `t.${token}`] };
}

export async function benefits(action?: 'invite' | 'redeem', code?: string): Promise<BenefitStatus> {
  const result = await request<BenefitStatus>(action ? '/v1/benefits/' + action : '/v1/benefits',
    action ? { method: 'POST', authenticated: true, body: {code} } : {authenticated: true});
  if (!result || typeof result.enabled !== 'boolean' || typeof result.inviteEnabled !== 'boolean' ||
    typeof result.announcement !== 'string' || typeof result.inviteCode !== 'string' ||
    typeof result.invited !== 'boolean' || ![result.giftedSeconds, result.inviteRewardSeconds, result.giftLimitSecondsPerUser]
      .every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('账户服务暂不支持福利功能');
  return result;
}

export async function billingPlans(): Promise<BillingCatalog> {
  if (!backendUrl) return { plans: [], loginConfigured: false, payConfigured: false,
    salesAvailable: false, salesUnavailableReason: '账户服务尚未配置', devAuth: false, purchasePolicy: null };
  return request('/v1/plans');
}

export async function openPurchasePolicy(kind: 'terms' | 'privacy' | 'refund', expectedDigest: string): Promise<void> {
  const policy = (await billingPlans()).purchasePolicy;
  if (!policy || policy.digest !== expectedDigest) throw new Error('购买条款已更新，请刷新后重新确认');
  const raw = policy?.[`${kind}Url`];
  if (!raw) throw new Error('购买条款尚未配置');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('购买条款地址无效');
  await shell.openExternal(url.toString());
}

export async function listBillingOrders(cursor?: string): Promise<BillingOrderPage> {
  return request(`/v1/orders${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { authenticated: true });
}

export async function createBillingOrder(input: BillingPurchaseRequest): Promise<{ orderId: string; qrDataUrl: string; minutes: number; amountFen: number }> {
  return request('/v1/orders', { method: 'POST', body: input, authenticated: true });
}

export async function billingOrderStatus(orderId: string): Promise<BillingOrderStatus> {
  return request(`/v1/orders/${encodeURIComponent(orderId)}`, { authenticated: true });
}

export async function billingOrderQr(orderId: string): Promise<{ qrDataUrl: string }> {
  return request(`/v1/orders/${encodeURIComponent(orderId)}/qr`, { authenticated: true });
}

export async function startBillingLease(llmProviderMode: 'platform' | 'custom' = 'platform'): Promise<LeaseResponse> {
  const result = await request<LeaseResponse>('/v1/interviews/start', {
    method: 'POST', body: { llmProviderMode }, authenticated: true,
  });
  finalizingLeaseId = null;
  finalizingUntil = 0;
  currentLeaseId = result.lease.id;
  return result;
}

export async function heartbeatBillingLease(id: string): Promise<LeaseResponse> {
  return request(`/v1/interviews/${encodeURIComponent(id)}/heartbeat`, { method: 'POST', authenticated: true });
}

export async function activateBillingLease(id: string): Promise<LeaseResponse> {
  return request(`/v1/interviews/${encodeURIComponent(id)}/activate`, { method: 'POST', authenticated: true });
}

export async function endBillingLease(id: string): Promise<LeaseResponse> {
  const requestedAt = Date.now();
  try {
    const result = await request<LeaseResponse>(`/v1/interviews/${encodeURIComponent(id)}/end`, { method: 'POST', authenticated: true });
    if (result.lease.status === 'ended' && result.lease.consumedSeconds > 0) {
      finalizingLeaseId = id;
      finalizingUntil = requestedAt + 90_000;
    }
    return result;
  }
  finally { if (currentLeaseId === id) currentLeaseId = null; }
}
