import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import QRCode from 'qrcode';
import { AdminAuth, AdminError, isPasswordHash } from './adminAuth';
import { asrConfigured, attachAsrProxy, forwardChat, llmConfigured, ProviderAccessExpiredError, testProviderConnection, type ProviderConfig } from './providers';
import { loadProviderSettings, providerEncryptionKey, saveProviderSettings, type SavedProviderSettings } from './providerSettings';
import { BillingStore, type Account, type Order } from './store';
import { EmailAuth } from './emailAuth';
import { EmailService } from './emailService';
import { EmailAuthError } from './emailValidation';
import { closeNativePayment, createNativePayment, createWechatRefund, exchangeWechatCode, loginConfigured, payConfigured, queryNativePayment,
  queryWechatRefund, verifyWechatNotification, wechatLoginUrl, WechatPayError, type WechatConfig } from './wechat';

interface Plan { id: string; minutes: number; amountFen: number }
interface PurchasePolicy { version: string; termsUrl: string; privacyUrl: string; refundUrl: string; digest: string }
interface ServerConfig extends WechatConfig, ProviderConfig {
  plans: Plan[];
  providerConfigKey?: string;
  adminUser?: string;
  adminPasswordHash?: string;
  devAuth?: boolean;
  emailAuthEnabled?: boolean;
  salesPaused?: boolean;
  trustProxyHeaders?: boolean;
  loginRequestsPerMinute?: number;
  policyVersion?: string;
  termsUrl?: string;
  privacyUrl?: string;
  refundUrl?: string;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

function responseJson(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  response.end(JSON.stringify(value));
}

function adminPage(response: ServerResponse, path: string): void {
  const filename = path === '/admin' || path === '/admin/' ? 'index.html' :
    /^\/admin\/assets\/[A-Za-z0-9._-]+$/.test(path) ? path.slice('/admin/'.length) : null;
  if (!filename) throw new HttpError(404, '页面不存在');
  let content: Buffer;
  try { content = readFileSync(join(__dirname, 'admin', filename)); }
  catch { throw new HttpError(404, '管理页面尚未构建'); }
  const mime = filename.endsWith('.js') ? 'text/javascript; charset=utf-8'
    : filename.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8';
  response.writeHead(200, { 'Content-Type': mime, 'Content-Length': content.length,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': filename === 'index.html' ? 'no-store' : 'public, max-age=31536000, immutable',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
  response.end(content);
}

function pageOptions(url: URL): { limit: number; cursor?: string } {
  const raw = url.searchParams.get('limit') ?? '20';
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, '每页条数无效');
  const cursor = url.searchParams.get('cursor') ?? undefined;
  if (cursor && cursor.length > 200) throw new HttpError(400, '分页参数无效');
  return { limit, cursor };
}

function devRequestAllowed(request: IncomingMessage, config: ServerConfig): boolean {
  return Boolean(config.devAuth && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? ''));
}

function salesUnavailableReason(config: ServerConfig): string | null {
  if (config.devAuth) return '本地测试模式不支持微信支付';
  if (config.salesPaused) return '购买功能已暂停';
  if (!loginConfigured(config) && config.emailAuthEnabled === false) return '用户登录服务尚未配置';
  if (!payConfigured(config)) return '微信支付服务尚未配置';
  if (!publicHttpsDomain(config.publicUrl)) return '正式购买需要公网 HTTPS 回调域名';
  if (!config.plans.length) return '面试时长套餐尚未配置';
  if (!llmConfigured(config)) return '模型服务尚未配置完成';
  if (!asrConfigured(config)) return '讯飞语音服务尚未配置完成';
  if (!purchasePolicy(config)) return '用户协议、隐私政策或退款说明尚未配置';
  return null;
}

function publicHttpsDomain(raw: string): boolean {
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/\.+$/, '');
    return url.protocol === 'https:' && host.includes('.') && !isIP(host) &&
      !host.endsWith('.localhost') && !host.endsWith('.local');
  } catch { return false; }
}

function purchasePolicy(config: ServerConfig): PurchasePolicy | null {
  const { policyVersion, termsUrl, privacyUrl, refundUrl } = config;
  if (!policyVersion || !termsUrl || !privacyUrl || !refundUrl ||
    ![termsUrl, privacyUrl, refundUrl].every(publicHttpsDomain)) return null;
  const snapshot = { version: policyVersion, termsUrl, privacyUrl, refundUrl };
  return { ...snapshot, digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') };
}

function responseHtml(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'" });
  response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>面试皇</title><style>body{font:16px/1.7 sans-serif;max-width:480px;margin:16vh auto;padding:24px;color:#2e252a}h1{color:#be0f2d}</style><h1>面试皇</h1><p>${message}</p></html>`);
}

async function bodyJson(request: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('invalid');
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, '请求内容不是有效 JSON');
  }
}

function providerSettingsInput(input: Record<string, unknown>, current: ProviderConfig): SavedProviderSettings {
  const allowed = ['llmBaseUrl', 'llmModel', 'visionModel', 'llmKey', 'xfyunAppId', 'xfyunAccessKeyId', 'xfyunAccessKeySecret'];
  if (Object.keys(input).some((name) => !allowed.includes(name))) throw new HttpError(400, '服务配置包含未知字段');
  const field = (name: keyof SavedProviderSettings, maxLength: number): string => {
    const value = input[name];
    if (typeof value !== 'string' || value.length > maxLength) throw new HttpError(400, `${name} 无效`);
    return value.trim();
  };
  const secret = (name: 'llmKey' | 'xfyunAccessKeySecret'): string => {
    const value = input[name];
    if (value === undefined || value === '') return current[name] ?? '';
    if (value === null) return '';
    if (typeof value !== 'string' || value.length > 4096) throw new HttpError(400, `${name} 无效`);
    return value.trim() || (current[name] ?? '');
  };
  const values: SavedProviderSettings = {
    llmBaseUrl: field('llmBaseUrl', 500), llmModel: field('llmModel', 100),
    visionModel: field('visionModel', 100), llmKey: secret('llmKey'),
    xfyunAppId: field('xfyunAppId', 100), xfyunAccessKeyId: field('xfyunAccessKeyId', 200),
    xfyunAccessKeySecret: secret('xfyunAccessKeySecret'),
  };
  if (values.llmBaseUrl && !llmConfigured({ ...values, llmModel: 'test', llmKey: 'test' })) {
    throw new HttpError(400, '模型服务地址无效，远程地址须使用 HTTPS');
  }
  return values;
}

async function bodyText(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function accountFromRequest(request: IncomingMessage, store: BillingStore): { account: Account; token: string } {
  const authorization = request.headers.authorization ?? '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token || token.length > 200) throw new HttpError(401, '请先登录', 'SESSION_EXPIRED');
  const account = store.accountForToken(token, Date.now(), true);
  if (!account) throw new HttpError(401, '登录已过期，请重新登录', 'SESSION_EXPIRED');
  if (account.status !== 'active') {
    store.transaction(() => store.endAccountLeases(account.id, 'account_disabled'));
    throw new HttpError(403, '账户已停用，请联系管理员', 'ACCOUNT_DISABLED');
  }
  return { account, token };
}

function missingWechatResource(error: unknown): boolean {
  return error instanceof WechatPayError && error.status === 404 &&
    (error.code === 'RESOURCE_NOT_EXISTS' || error.code === 'ORDER_NOT_EXIST');
}

async function refreshOrder(store: BillingStore, config: ServerConfig, order: Order,
  shutdownSignal?: AbortSignal): Promise<Order> {
  if (order.status !== 'pending' || !payConfigured(config)) return order;
  let result;
  try { result = await queryNativePayment(config, order.id, shutdownSignal); }
  catch (error) {
    if (!missingWechatResource(error)) throw error;
    store.reconcileMissingPaymentOrder(order);
    return store.getOrder(order.id)!;
  }
  if (!result.paid && !result.closed && result.tradeState === 'NOTPAY' && salesUnavailableReason(config)) {
    let closeFailure: unknown = null;
    try { await closeNativePayment(config, order.id, shutdownSignal); }
    catch (error) { closeFailure = error; }
    try { result = await queryNativePayment(config, order.id, shutdownSignal); }
    catch (error) {
      store.recordPaymentAudit(order, closeFailure ? 'CLOSE_FAILED' : 'CLOSE_UNCONFIRMED');
      throw error;
    }
    if (!result.paid && !result.closed) {
      store.recordPaymentAudit(order, closeFailure ? 'CLOSE_FAILED' : 'CLOSE_UNCONFIRMED');
      if (closeFailure) throw closeFailure;
      return store.getOrder(order.id)!;
    }
  }
  if (!result.paid && !result.closed && salesUnavailableReason(config)) {
    store.recordPaymentAudit(order, 'CLOSE_DEFERRED');
    return store.getOrder(order.id)!;
  }
  if (result.paid) {
    if (result.amountFen !== order.amountFen) throw new Error('微信支付金额不匹配');
    store.creditPaidOrder(order.id, result.amountFen);
  } else if (result.closed) store.closeOrder(order.id);
  store.recordPaymentAudit(store.getOrder(order.id)!, result.tradeState);
  return store.getOrder(order.id)!;
}

async function inBatches<T>(items: T[], batchSize: number, work: (item: T) => Promise<void>,
  shutdownSignal?: AbortSignal): Promise<void> {
  for (let index = 0; index < items.length; index += batchSize) {
    if (shutdownSignal?.aborted) return;
    await Promise.all(items.slice(index, index + batchSize).map(work));
  }
}

export function createBillingServer(store: BillingStore, config: ServerConfig) {
  const providerKey = providerEncryptionKey(config.providerConfigKey);
  const mail = new EmailService(store.db, providerKey, Boolean(config.devAuth));
  const emailAuth = new EmailAuth(store, mail, providerKey);
  const adminBenefitConfig = () => {
    const { inviteRewardSeconds, giftLimitSecondsPerUser, ...rest } = store.getBenefitConfig();
    return { ...rest, inviteRewardSeconds, giftLimitSecondsPerUser, inviteRewardMinutes: Math.ceil(inviteRewardSeconds / 60),
      giftLimitMinutesPerUser: Math.ceil(giftLimitSecondsPerUser / 60) };
  };
  const providerCapabilities = () => ({ asr: asrConfigured(config), llm: llmConfigured(config) });
  const localEmailRequest = (request: IncomingMessage) => {
    const address = server.address();
    return devRequestAllowed(request, config) && Boolean(address && typeof address === 'object' &&
      ['127.0.0.1', '::1'].includes(address.address));
  };
  const authCapabilities = (request: IncomingMessage) => {
    const enabled = config.emailAuthEnabled !== false;
    const available = enabled && mail.ready && (mail.mode !== 'development' || localEmailRequest(request));
    return { emailLogin: enabled, emailRegister: available && mail.registrationEnabled,
      emailPasswordReset: available, wechatLogin: loginConfigured(config),
      devLogin: devRequestAllowed(request, config),
      emailDeliveryMode: available ? mail.mode : 'disabled' };
  };
  const requestIp = (request: IncomingMessage): string => {
    const forwarded = request.headers['x-real-ip'];
    return config.trustProxyHeaders && typeof forwarded === 'string' && isIP(forwarded)
      ? forwarded : request.socket.remoteAddress ?? 'unknown';
  };
  const savedProvider = loadProviderSettings(store.db, providerKey);
  if (savedProvider) Object.assign(config, savedProvider.values);
  let providerUpdatedAt = savedProvider?.updatedAt ?? null;
  let providerTestInFlight = false;
  const providerStatus = () => ({
    llmBaseUrl: config.llmBaseUrl ?? '', llmModel: config.llmModel ?? '', visionModel: config.visionModel ?? '',
    hasLlmKey: Boolean(config.llmKey), xfyunAppId: config.xfyunAppId ?? '',
    xfyunAccessKeyId: config.xfyunAccessKeyId ?? '', hasXfyunAccessKeySecret: Boolean(config.xfyunAccessKeySecret),
    llmConfigured: llmConfigured(config), asrConfigured: asrConfigured(config),
    canEdit: Boolean(providerKey), updatedAt: providerUpdatedAt,
  });
  const adminAuth = new AdminAuth(store, config.adminUser ?? '', config.adminPasswordHash ?? '',
    config.publicUrl, config.trustProxyHeaders);
  const providerShutdown = new AbortController();
  const reconciliationShutdown = new AbortController();
  const loginRequestTimes: number[] = [];
  const activeChatUsers = new Map<string, Promise<void>>();
  const orderQueryTimes = new Map<string, number>();
  const inFlightOrderQueries = new Map<string, Promise<Order>>();
  const refreshPendingOrder = (order: Order): Promise<Order> => {
    const running = inFlightOrderQueries.get(order.id);
    if (running) return running;
    const now = Date.now();
    const lastQueryAt = orderQueryTimes.get(order.id);
    if (lastQueryAt !== undefined && now >= lastQueryAt && now - lastQueryAt < 5_000) {
      return Promise.resolve(store.getOrder(order.id) ?? order);
    }
    orderQueryTimes.delete(order.id);
    orderQueryTimes.set(order.id, now);
    if (orderQueryTimes.size > 1_000) orderQueryTimes.delete(orderQueryTimes.keys().next().value!);
    const query = refreshOrder(store, config, order, reconciliationShutdown.signal)
      .finally(() => inFlightOrderQueries.delete(order.id));
    inFlightOrderQueries.set(order.id, query);
    return query;
  };
  let reconciliationTask: Promise<void> | null = null;
  let reconcileCursor: string | undefined;
  let refundCursor: string | undefined;
  let auditCursor: string | undefined;
  let auditRefundCursor: string | undefined;
  let nextAuditAt = 0;
  let lastReconcileAt: number | null = null;
  let lastAuditAt: number | null = null;
  let lastReconcileErrors = 0;
  let auditSweepErrors = 0;
  const runReconciliation = async (): Promise<void> => {
    let reconcileErrors = 0;
    const page = store.pendingOrders(100, reconcileCursor);
    reconcileCursor = page.nextCursor ?? undefined;
    await inBatches(page.items, 5, async (order) => {
      try { await refreshPendingOrder(order); }
      catch (error) { reconcileErrors++; console.warn('Order reconciliation failed:', order.id, error); }
    }, reconciliationShutdown.signal);
    const refunds = store.pendingRefunds(100, refundCursor);
    refundCursor = refunds.nextCursor ?? undefined;
    await inBatches(refunds.items, 5, async (refund) => {
      try {
        let status: 'pending' | 'success' | 'failed';
        try { status = await queryWechatRefund(config, refund, reconciliationShutdown.signal); }
        catch (error) {
          if (reconciliationShutdown.signal.aborted) throw error;
          if (!missingWechatResource(error)) throw error;
          status = await createWechatRefund(config, refund, reconciliationShutdown.signal);
        }
        if (status !== 'pending') store.settleRefund(refund.id, status);
      } catch (error) { reconcileErrors++; console.warn('Refund reconciliation failed:', refund.id, error); }
    }, reconciliationShutdown.signal);
    if (Date.now() >= nextAuditAt) {
      const audits = store.settledOrders(100, auditCursor);
      auditCursor = audits.nextCursor ?? undefined;
      await inBatches(audits.items, 5, async (order) => {
        try {
          const provider = await queryNativePayment(config, order.id, reconciliationShutdown.signal);
          const compareAmount = provider.tradeState === 'SUCCESS' || provider.tradeState === 'REFUND';
          store.recordPaymentAudit(order, compareAmount && provider.amountFen !== order.amountFen
            ? 'AMOUNT_MISMATCH' : provider.tradeState);
        } catch (error) { auditSweepErrors++; console.warn('Payment audit failed:', order.id, error); }
      }, reconciliationShutdown.signal);
      const completedRefunds = store.successfulRefunds(100, auditRefundCursor);
      auditRefundCursor = completedRefunds.nextCursor ?? undefined;
      await inBatches(completedRefunds.items, 5, async (refund) => {
        try {
          const status = await queryWechatRefund(config, refund, reconciliationShutdown.signal);
          const order = store.getOrder(refund.orderId);
          if (order) store.recordPaymentAudit(order,
            status === 'success' ? 'REFUND' : `REFUND_${status.toUpperCase()}`);
        } catch (error) { auditSweepErrors++; console.warn('Completed refund audit failed:', refund.id, error); }
      }, reconciliationShutdown.signal);
      if (!auditCursor && !auditRefundCursor) {
        if (auditSweepErrors === 0) lastAuditAt = Date.now();
        nextAuditAt = Date.now() + (auditSweepErrors ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000);
        auditSweepErrors = 0;
      }
    }
    lastReconcileErrors = reconcileErrors;
    lastReconcileAt = Date.now();
  };
  const reconcile = (): Promise<void> => {
    if (reconciliationShutdown.signal.aborted || !payConfigured(config)) return Promise.resolve();
    if (reconciliationTask) return reconciliationTask;
    const task = runReconciliation();
    reconciliationTask = task.finally(() => { reconciliationTask = null; });
    return reconciliationTask;
  };
  const stopReconciliation = async (): Promise<void> => {
    reconciliationShutdown.abort();
    if (reconciliationTask) await Promise.allSettled([reconciliationTask]);
  };
  const activeRequests = new Set<Promise<void>>();
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const method = request.method ?? 'GET';
      const url = new URL(request.url ?? '/', config.publicUrl || 'http://localhost');
      const path = url.pathname;
      if (method === 'GET' && path === '/health') {
        try { store.db.prepare('SELECT 1 FROM users LIMIT 1').get(); }
        catch { return responseJson(response, 503, { ok: false }); }
        return responseJson(response, 200, { ok: true });
      }
      if (method === 'GET' && (path === '/admin' || path === '/admin/' || path.startsWith('/admin/assets/'))) return adminPage(response, path);
      if (path.startsWith('/admin/api/')) {
        if (method === 'POST' && path === '/admin/api/login') {
          adminAuth.assertSameOrigin(request);
          const input = await bodyJson(request);
          if (typeof input.username !== 'string' || input.username.length > 80 || typeof input.password !== 'string' || input.password.length > 200) {
            throw new HttpError(400, '登录信息无效');
          }
          const token = adminAuth.login(request, input.username, input.password);
          return responseJson(response, 200, { ok: true }, { 'Set-Cookie': adminAuth.cookie(token) });
        }
        if (method === 'POST' && path === '/admin/api/logout') {
          adminAuth.assertSameOrigin(request);
          adminAuth.logout(request);
          return responseJson(response, 200, { ok: true }, { 'Set-Cookie': adminAuth.cookie(null) });
        }
        adminAuth.requireAdmin(request);
        if (path === '/admin/api/email-config' && method === 'GET') return responseJson(response, 200, mail.status());
        if (path === '/admin/api/email-config' && method === 'PUT') {
          adminAuth.assertSameOrigin(request);
          const input = await bodyJson(request);
          if ((input.mode === 'development' || (input.mode === undefined && mail.mode === 'development')) && !localEmailRequest(request)) {
            throw new HttpError(400, '本地测试邮件仅限回环监听的开发环境');
          }
          return responseJson(response, 200, mail.save(input));
        }
        if (path === '/admin/api/email-config/test' && method === 'POST') {
          adminAuth.assertSameOrigin(request);
          const input = await bodyJson(request);
          const draft = input.draft as { mode?: unknown } | undefined;
          if ((draft?.mode === 'development' || (!draft?.mode && mail.mode === 'development')) && !localEmailRequest(request)) {
            throw new HttpError(400, '本地测试邮件仅限回环监听的开发环境');
          }
          return responseJson(response, 200, await mail.test(input));
        }
        if (path === '/admin/api/email-dev-inbox' && method === 'GET') {
          if (!localEmailRequest(request)) throw new HttpError(404, '接口不存在');
          return responseJson(response, 200, mail.developmentInbox(pageOptions(url).limit));
        }
        if (method === 'GET' && path === '/admin/api/provider-config') {
          return responseJson(response, 200, providerStatus());
        }
        if (method === 'PUT' && path === '/admin/api/provider-config') {
          adminAuth.assertSameOrigin(request);
          if (!providerKey) throw new HttpError(503, '请先在服务端配置 COACH_PROVIDER_CONFIG_KEY');
          const values = providerSettingsInput(await bodyJson(request), config);
          providerUpdatedAt = saveProviderSettings(store.db, providerKey, values);
          Object.assign(config, values);
          return responseJson(response, 200, providerStatus());
        }
        if (method === 'POST' && path === '/admin/api/provider-config/test') {
          adminAuth.assertSameOrigin(request);
          if (providerTestInFlight) throw new HttpError(429, '已有服务测试正在进行');
          const input = await bodyJson(request);
          if (input.kind !== 'llm' && input.kind !== 'asr') throw new HttpError(400, '测试服务类型无效');
          const { kind, ...draft } = input;
          const values = providerSettingsInput(kind === 'asr' ? { ...draft, llmBaseUrl: '' } : draft, config);
          providerTestInFlight = true;
          try { return responseJson(response, 200, await testProviderConnection(kind, { ...config, ...values })); }
          finally { providerTestInFlight = false; }
        }
        if (method === 'GET' && path === '/admin/api/me') return responseJson(response, 200,
          { username: config.adminUser, payConfigured: payConfigured(config), benefitsSupported: true,
            salesUnavailableReason: salesUnavailableReason(config) });
        if (method === 'GET' && path === '/admin/api/benefits') {
          return responseJson(response, 200, adminBenefitConfig());
        }
        if (method === 'PUT' && path === '/admin/api/benefits') {
          adminAuth.assertSameOrigin(request);
          const input = await bodyJson(request);
          const minuteSettingsValid = typeof input.inviteRewardMinutes === 'number' && Number.isSafeInteger(input.inviteRewardMinutes) &&
            input.inviteRewardMinutes >= 0 && input.inviteRewardMinutes <= 1440 &&
            typeof input.giftLimitMinutesPerUser === 'number' && Number.isSafeInteger(input.giftLimitMinutesPerUser) &&
            input.giftLimitMinutesPerUser >= 0 && input.giftLimitMinutesPerUser <= 10080;
          const secondSettingsValid = typeof input.inviteRewardSeconds === 'number' && Number.isSafeInteger(input.inviteRewardSeconds) &&
            input.inviteRewardSeconds >= 0 && input.inviteRewardSeconds <= 86_400 &&
            typeof input.giftLimitSecondsPerUser === 'number' && Number.isSafeInteger(input.giftLimitSecondsPerUser) &&
            input.giftLimitSecondsPerUser >= 0 && input.giftLimitSecondsPerUser <= 604_800;
          if (typeof input.enabled !== 'boolean' || typeof input.inviteEnabled !== 'boolean' ||
            typeof input.announcement !== 'string' || (!minuteSettingsValid && !secondSettingsValid)) throw new HttpError(400, '赠送设置无效');
          const inviteRewardSeconds = minuteSettingsValid ? (input.inviteRewardMinutes as number) * 60 : input.inviteRewardSeconds as number;
          const giftLimitSecondsPerUser = minuteSettingsValid ? (input.giftLimitMinutesPerUser as number) * 60 : input.giftLimitSecondsPerUser as number;
          try {
            store.setBenefitConfig({ enabled: input.enabled, announcement: input.announcement,
              inviteEnabled: input.inviteEnabled, inviteRewardSeconds,
              giftLimitSecondsPerUser }, Date.now(), config.adminUser ?? 'admin');
            return responseJson(response, 200, adminBenefitConfig());
          } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : '赠送设置无效'); }
        }
        if (method === 'POST' && path === '/admin/api/benefits/codes') {
          adminAuth.assertSameOrigin(request);
          const input = await bodyJson(request);
          const minuteDurationValid = typeof input.minutes === 'number' && Number.isSafeInteger(input.minutes) && input.minutes >= 1 && input.minutes <= 1440;
          const secondDurationValid = typeof input.seconds === 'number' && Number.isSafeInteger(input.seconds) && input.seconds >= 1 && input.seconds <= 86_400;
          if ((!minuteDurationValid && !secondDurationValid) ||
            (input.note !== undefined && (typeof input.note !== 'string' || [...input.note].length > 80))) {
            throw new HttpError(400, '兑换码参数无效');
          }
          try {
            const created = store.createBenefitCode(minuteDurationValid ? (input.minutes as number) * 60 : input.seconds as number,
              typeof input.note === 'string' ? input.note : '', Date.now(), config.adminUser ?? 'admin');
            return responseJson(response, 201, { code: created.code, seconds: created.seconds, minutes: created.seconds / 60 });
          }
          catch (error) { throw new HttpError(400, error instanceof Error ? error.message : '兑换码生成失败'); }
        }
        if (method === 'GET' && path === '/admin/api/users') {
          const { limit, cursor } = pageOptions(url);
          const query = (url.searchParams.get('q') ?? '').trim();
          if (query.length > 254) throw new HttpError(400, '搜索内容过长');
          return responseJson(response, 200, store.listAdminUsers(limit, cursor, query));
        }
        if (method === 'GET' && path === '/admin/api/audits') {
          return responseJson(response, 200, { items: store.openPaymentAudits() });
        }
        if (method === 'GET' && path === '/admin/api/operations') {
          return responseJson(response, 200, { ...store.operationalCounts(), lastReconcileAt,
            lastReconcileErrors, lastAuditAt });
        }
        const refundMatch = /^\/admin\/api\/orders\/([A-Za-z0-9]{5,80})\/refund$/.exec(path);
        if (method === 'POST' && refundMatch) {
          adminAuth.assertSameOrigin(request);
          if (!payConfigured(config)) throw new HttpError(503, '微信支付尚未配置');
          const input = await bodyJson(request);
          if (typeof input.reason !== 'string' || input.reason.trim().length < 2 || input.reason.trim().length > 200) {
            throw new HttpError(400, '请填写 2 至 200 字的退款原因');
          }
          let refund;
          try { refund = store.reserveRefund(refundMatch[1], input.reason.trim(), Date.now(), config.adminUser ?? null); }
          catch (error) { throw new HttpError(409, error instanceof Error ? error.message : '无法申请退款'); }
          try {
            const status = await createWechatRefund(config, refund);
            if (status !== 'pending') refund = store.settleRefund(refund.id, status);
          } catch (error) { console.warn('Refund creation needs reconciliation:', refund.id, error); }
          return responseJson(response, refund.status === 'pending' ? 202 : 200,
            { refund, account: store.getAccount(refund.userId) });
        }
        const userMatch = /^\/admin\/api\/users\/([0-9a-f-]{36})(?:\/(orders|ledger|interviews))?$/.exec(path);
        if (method === 'GET' && userMatch) {
          const user = store.getAdminUser(userMatch[1]);
          if (!user) throw new HttpError(404, '用户不存在');
          if (!userMatch[2]) return responseJson(response, 200, { user });
          const { limit, cursor } = pageOptions(url);
          return responseJson(response, 200, userMatch[2] === 'orders'
            ? store.listAdminOrders(user.id, limit, cursor) : userMatch[2] === 'interviews'
              ? store.listAdminInterviews(user.id, limit, cursor) : store.listAdminLedger(user.id, limit, cursor));
        }
        throw new HttpError(404, '管理接口不存在');
      }
      if (method === 'GET' && path === '/v1/plans') {
        const reason = salesUnavailableReason(config);
        return responseJson(response, 200, { plans: config.plans, loginConfigured: loginConfigured(config),
          payConfigured: payConfigured(config), salesAvailable: reason === null, salesUnavailableReason: reason,
          devAuth: Boolean(config.devAuth), purchasePolicy: purchasePolicy(config), auth: authCapabilities(request) });
      }
      if (path.startsWith('/v1/auth/email/') && method === 'POST') {
        if (config.emailAuthEnabled === false) throw new HttpError(503, '邮箱登录服务尚未开启', 'SERVICE_UNAVAILABLE');
        if (path !== '/v1/auth/email/login' && mail.mode === 'development' && !localEmailRequest(request)) {
          throw new HttpError(503, '邮件服务暂不可用', 'EMAIL_UNAVAILABLE');
        }
        const input = await bodyJson(request, 8192);
        const ip = requestIp(request);
        if (path === '/v1/auth/email/code') return responseJson(response, 202, emailAuth.requestCode(input, ip));
        if (path === '/v1/auth/email/reset-password') return responseJson(response, 200, await emailAuth.resetPassword(input, ip));
        if (path === '/v1/auth/email/register' || path === '/v1/auth/email/login') {
          const registering = path.endsWith('/register');
          const result = registering ? await emailAuth.register(input, ip) : await emailAuth.login(input, ip);
          return responseJson(response, registering ? 201 : 200, { ...result,
            capabilities: providerCapabilities(), usage: store.accountUsage(result.account.id) });
        }
        throw new HttpError(404, '接口不存在');
      }
      if (method === 'POST' && path === '/dev/login' && devRequestAllowed(request, config)) {
        const input = await bodyJson(request);
        if (typeof input.name !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(input.name)) throw new HttpError(400, '测试用户名无效');
        return responseJson(response, 200, store.issueDevToken(input.name));
      }
      if (method === 'POST' && path === '/dev/credit' && devRequestAllowed(request, config)) {
        const { account } = accountFromRequest(request, store);
        const input = await bodyJson(request);
        if (![30, 60, 120].includes(Number(input.minutes))) throw new HttpError(400, '测试套餐无效');
        const order = store.createOrder(account.id, Number(input.minutes), 1, Date.now(), undefined, 'development');
        return responseJson(response, 200, { account: store.creditPaidOrder(order.id, 1), orderId: order.id });
      }
      if (method === 'POST' && path === '/v1/auth/device') {
        if (!loginConfigured(config)) throw new HttpError(503, '微信登录尚未配置');
        const now = Date.now();
        if (loginRequestTimes.length && now < loginRequestTimes[0]) loginRequestTimes.length = 0;
        while (loginRequestTimes.length && loginRequestTimes[0] <= now - 60_000) loginRequestTimes.shift();
        if (loginRequestTimes.length >= (config.loginRequestsPerMinute ?? 300)) {
          throw new HttpError(429, '登录请求过于频繁，请稍后再试');
        }
        loginRequestTimes.push(now);
        const deviceId = store.createDevice();
        return responseJson(response, 201, { deviceId, loginUrl: `${config.publicUrl}/auth/wechat/start?device=${encodeURIComponent(deviceId)}` });
      }
      const deviceMatch = /^\/v1\/auth\/device\/([0-9a-f-]{72})$/.exec(path);
      if (method === 'GET' && deviceMatch) return responseJson(response, 200, store.pollDevice(deviceMatch[1]));
      if (method === 'GET' && path === '/auth/wechat/start') {
        if (!loginConfigured(config)) throw new HttpError(503, '微信登录尚未配置');
        const deviceId = url.searchParams.get('device') ?? '';
        const state = randomBytes(24).toString('hex');
        if (!store.createOAuthState(deviceId, state)) throw new HttpError(400, '登录请求已过期，请在软件中重新开始');
        response.writeHead(302, { Location: wechatLoginUrl(config, state), 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (method === 'GET' && path === '/auth/wechat/callback') {
        const state = url.searchParams.get('state') ?? '';
        const code = url.searchParams.get('code') ?? '';
        if (!state || !code || !store.isOAuthStateValid(state)) throw new HttpError(400, '微信授权已过期，请在软件中重新开始');
        const openid = await exchangeWechatCode(config, code);
        if (!store.completeOAuth(state, openid, randomBytes(32).toString('base64url'))) throw new HttpError(400, '登录请求已使用或过期');
        return responseHtml(response, 200, '微信登录成功，请返回面试皇。');
      }
      if (method === 'GET' && path === '/v1/me') {
        const { account } = accountFromRequest(request, store);
        return responseJson(response, 200, { account, capabilities: providerCapabilities(), usage: store.accountUsage(account.id) });
      }
      if (method === 'GET' && path === '/v1/benefits') {
        const { account } = accountFromRequest(request, store);
        return responseJson(response, 200, store.benefitStatus(account.id));
      }
      if (method === 'POST' && path === '/v1/benefits/redeem') {
        const { account } = accountFromRequest(request, store);
        const input = await bodyJson(request);
        if (typeof input.code !== 'string' || input.code.trim().length < 3 || input.code.length > 100) {
          throw new HttpError(400, '兑换码无效');
        }
        try { store.redeemBenefit(account.id, input.code); }
        catch (error) { throw new HttpError(409, error instanceof Error ? error.message : '兑换失败'); }
        return responseJson(response, 200, store.benefitStatus(account.id));
      }
      if (method === 'POST' && path === '/v1/benefits/invite') {
        const { account } = accountFromRequest(request, store);
        const input = await bodyJson(request);
        if (typeof input.code !== 'string' || input.code.trim().length < 3 || input.code.length > 100) {
          throw new HttpError(400, '邀请码无效');
        }
        try { store.inviteBenefit(account.id, input.code); }
        catch (error) { throw new HttpError(409, error instanceof Error ? error.message : '邀请失败'); }
        return responseJson(response, 200, store.benefitStatus(account.id));
      }
      const ownModelMatch = /^\/v1\/provider\/own\/(interview|prep|test)$/.exec(path);
      if (method === 'POST' && ownModelMatch) {
        const { account } = accountFromRequest(request, store);
        const purpose = ownModelMatch[1] as 'interview' | 'prep' | 'test';
        const input = await bodyJson(request);
        const leaseId = typeof input.leaseId === 'string' ? input.leaseId : undefined;
        try { store.authorizeProvider(account.id, purpose, leaseId); }
        catch (error) { throw new HttpError(403, error instanceof Error ? error.message : '模型请求不可用'); }
        return responseJson(response, 200, { ok: true });
      }
      const chatMatch = /^\/v1\/provider\/chat\/(interview|prep|test)$/.exec(path);
      if (method === 'POST' && chatMatch) {
        const { account, token } = accountFromRequest(request, store);
        const purpose = chatMatch[1] as 'interview' | 'prep' | 'test';
        const leaseId = request.headers['x-coach-lease'];
        const previousChat = activeChatUsers.get(account.id);
        if (previousChat) {
          let waitTimer!: ReturnType<typeof setTimeout>;
          await Promise.race([previousChat, new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, 500);
          })]);
          clearTimeout(waitTimer);
          if (response.destroyed) return;
          if (activeChatUsers.has(account.id)) throw new HttpError(429, '已有模型请求正在处理');
        }
        let releaseChat!: () => void;
        const chatDone = new Promise<void>((resolve) => { releaseChat = resolve; });
        activeChatUsers.set(account.id, chatDone);
        try {
          try { store.authorizeProvider(account.id, purpose, typeof leaseId === 'string' ? leaseId : undefined); }
          catch (error) { throw new HttpError(403, error instanceof Error ? error.message : '模型请求不可用'); }
          const input = await bodyJson(request, 3_000_000);
          return await forwardChat(input, config, response, () => {
            if (store.accountForToken(token)?.id !== account.id) {
              throw new ProviderAccessExpiredError('登录已过期，请重新登录');
            }
            if (purpose === 'interview') store.leaseForProxy(account.id, typeof leaseId === 'string' ? leaseId : '');
            else if (store.getAccount(account.id).balanceSeconds <= 0) {
              throw new ProviderAccessExpiredError('面试时长已用完');
            }
          }, providerShutdown.signal);
        } finally {
          activeChatUsers.delete(account.id);
          releaseChat();
        }
      }
      if (method === 'POST' && path === '/v1/auth/logout') {
        const { token, account } = accountFromRequest(request, store);
        store.transaction(() => { store.revokeToken(token); store.endAccountLeases(account.id, 'logout'); });
        return responseJson(response, 200, { ok: true });
      }
      if (method === 'GET' && path === '/v1/orders') {
        const { account } = accountFromRequest(request, store);
        const { limit, cursor } = pageOptions(url);
        const page = store.listUserOrders(account.id, limit, cursor);
        if (salesUnavailableReason(config)) page.items.forEach((order) => { order.canResumePayment = false; });
        return responseJson(response, 200, page);
      }
      if (method === 'POST' && path === '/v1/orders') {
        const { account } = accountFromRequest(request, store);
        const salesError = salesUnavailableReason(config);
        if (salesError) throw new HttpError(503, salesError);
        const input = await bodyJson(request);
        const plan = config.plans.find((candidate) => candidate.id === input.planId);
        if (!plan) throw new HttpError(400, '套餐不存在');
        if (input.expectedMinutes !== plan.minutes || input.expectedAmountFen !== plan.amountFen) {
          throw new HttpError(409, '套餐内容或价格已更新，请刷新后重新确认');
        }
        const policy = purchasePolicy(config)!;
        if (input.acceptedPolicyVersion !== policy.version || input.acceptedPolicyDigest !== policy.digest) {
          throw new HttpError(409, '购买条款已更新，请重新查看并确认');
        }
        const order = store.createOrder(account.id, plan.minutes, plan.amountFen, Date.now(), policy);
        let codeUrl: string;
        try { codeUrl = await createNativePayment(config, order); }
        catch (error) {
          // A timeout can occur after WeChat creates the order; keep it queryable for reconciliation.
          console.warn('Native payment creation needs reconciliation:', order.id, error);
          throw new HttpError(503, `下单状态待确认，订单号 ${order.id}。若已扣款，请稍后刷新余额或联系管理员`);
        }
        store.setOrderCodeUrl(order.id, codeUrl);
        const qrDataUrl = await QRCode.toDataURL(codeUrl, { margin: 2, width: 240 });
        return responseJson(response, 201, { orderId: order.id, qrDataUrl, minutes: order.minutes, amountFen: order.amountFen });
      }
      const orderQrMatch = /^\/v1\/orders\/([A-Za-z0-9]+)\/qr$/.exec(path);
      if (method === 'GET' && orderQrMatch) {
        const { account } = accountFromRequest(request, store);
        const order = store.getOrder(orderQrMatch[1]);
        if (!order || order.userId !== account.id) throw new HttpError(404, '订单不存在');
        const salesError = salesUnavailableReason(config);
        if (salesError) throw new HttpError(503, salesError);
        const codeUrl = store.resumablePaymentCode(account.id, order.id);
        if (!codeUrl) throw new HttpError(409, '该订单二维码已失效，请重新下单或等待查单结果');
        const qrDataUrl = await QRCode.toDataURL(codeUrl, { margin: 2, width: 240 });
        return responseJson(response, 200, { order, qrDataUrl });
      }
      const orderMatch = /^\/v1\/orders\/([A-Za-z0-9]+)$/.exec(path);
      if (method === 'GET' && orderMatch) {
        const { account } = accountFromRequest(request, store);
        const order = store.getOrder(orderMatch[1]);
        if (!order || order.userId !== account.id) throw new HttpError(404, '订单不存在');
        const refreshed = await refreshPendingOrder(order);
        return responseJson(response, 200, { order: refreshed, account: store.getAccount(account.id) });
      }
      if (method === 'POST' && (path === '/pay/wechat/notify' || path === '/pay/wechat/refund-notify')) {
        if (!payConfigured(config)) throw new HttpError(503, '微信支付尚未配置');
        const raw = await bodyText(request, 262_144);
        try { verifyWechatNotification(config, request.headers, raw); }
        catch { throw new HttpError(401, '微信支付通知签名无效'); }
        // The signed callback only triggers reconciliation; a verified order query credits the account.
        responseJson(response, 200, { code: 'SUCCESS', message: '成功' });
        void reconcile().catch((error) => console.error('Payment reconciliation failed:', error));
        return;
      }
      if (method === 'POST' && path === '/v1/interviews/start') {
        const { account } = accountFromRequest(request, store);
        const input = request.headers['content-type']?.includes('application/json') ? await bodyJson(request) : {};
        if (input.llmProviderMode !== undefined && input.llmProviderMode !== 'platform' && input.llmProviderMode !== 'custom') {
          throw new HttpError(400, '回答模型模式无效');
        }
        if (!config.devAuth && !asrConfigured(config)) throw new HttpError(503, '面试语音服务尚未配置完成');
        if (!config.devAuth && input.llmProviderMode !== 'custom' && !llmConfigured(config)) throw new HttpError(503, '面试模型服务尚未配置完成');
        return responseJson(response, 201, store.startLease(account.id));
      }
      const leaseMatch = /^\/v1\/interviews\/([0-9a-f-]{36})\/(activate|heartbeat|end)$/.exec(path);
      if (method === 'POST' && leaseMatch) {
        const { account } = accountFromRequest(request, store);
        return responseJson(response, 200, leaseMatch[2] === 'activate' ? store.activateLease(account.id, leaseMatch[1])
          : leaseMatch[2] === 'heartbeat' ? store.heartbeat(account.id, leaseMatch[1]) : store.endLease(account.id, leaseMatch[1]));
      }
      throw new HttpError(404, '接口不存在');
    } catch (error) {
      if (response.destroyed) return;
      const status = error instanceof HttpError || error instanceof AdminError || error instanceof EmailAuthError ? error.status
        : error instanceof ProviderAccessExpiredError ? 403
          : (providerShutdown.signal.aborted || reconciliationShutdown.signal.aborted) &&
              error instanceof Error && error.name === 'AbortError' ? 503
            : error instanceof RangeError ? 400 : 500;
      if (status === 500) console.error('Billing request failed:', error);
      const code = error instanceof EmailAuthError || error instanceof HttpError ? error.code : undefined;
      const retry = error instanceof EmailAuthError ? error.retryAfterSeconds : undefined;
      if (!response.headersSent) responseJson(response, status, {
        error: status !== 500 && error instanceof Error ? error.message : '服务暂不可用',
        ...(code ? { code } : {}), ...(retry ? { retryAfterSeconds: retry } : {}),
      }, retry ? { 'Retry-After': String(retry) } : {});
      else response.destroy(error instanceof Error ? error : undefined);
    }
  };
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 20_000,
    connectionsCheckingInterval: 1_000 }, (request, response) => {
    const running = handleRequest(request, response);
    activeRequests.add(running);
    void running.then(() => { activeRequests.delete(running); }, (error) => {
      activeRequests.delete(running);
      console.error('Billing request failed after response:', error);
      response.destroy(error);
    });
  });
  const drainRequests = async (): Promise<void> => {
    await Promise.allSettled([...activeRequests]);
    await mail.drain();
  };
  const closeAsr = attachAsrProxy(server, store, config);
  server.on('close', () => mail.close());
  const closeProviders = () => { providerShutdown.abort(); closeAsr(); mail.close(); };
  return { server, reconcile, closeProviders, stopReconciliation, drainRequests };
}

export function normalizePublicUrl(raw: string): string {
  if (!raw.trim()) return '';
  let url: URL;
  try { url = new URL(raw.trim()); }
  catch { throw new Error('COACH_PUBLIC_URL 不是有效地址'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('COACH_PUBLIC_URL 必须是 HTTPS 地址');
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('COACH_PUBLIC_URL 只能填写域名和端口');
  }
  return url.origin;
}

function normalizePolicyUrl(raw: string, name: string): string {
  if (!raw.trim()) return '';
  let url: URL;
  try { url = new URL(raw.trim()); }
  catch { throw new Error(`${name} 不是有效地址`); }
  if (!publicHttpsDomain(raw) || url.username || url.password || url.hash) {
    throw new Error(`${name} 必须是无账号和片段的公网 HTTPS 域名地址`);
  }
  return url.toString();
}

export function fromEnvironment(): ServerConfig {
  const publicUrl = normalizePublicUrl(process.env.COACH_PUBLIC_URL ?? '');
  const salesPaused = process.env.COACH_SALES_PAUSED ?? '0';
  const emailEnabled = process.env.COACH_EMAIL_AUTH_ENABLED ?? '1';
  if (!['0', '1'].includes(emailEnabled)) throw new Error('COACH_EMAIL_AUTH_ENABLED 必须是 0 或 1');
  if (salesPaused !== '0' && salesPaused !== '1') throw new Error('COACH_SALES_PAUSED 必须是 0 或 1');
  const policyVersion = (process.env.COACH_POLICY_VERSION ?? '').trim();
  if (policyVersion && !/^[A-Za-z0-9._-]{1,64}$/.test(policyVersion)) {
    throw new Error('COACH_POLICY_VERSION 只能使用 1 至 64 位字母、数字、点、下划线或连字符');
  }
  const plans = [30, 60, 120].flatMap((minutes): Plan[] => {
    const name = `COACH_PRICE_${minutes}_FEN`;
    const raw = process.env[name];
    if (!raw) return [];
    const amountFen = Number(raw);
    if (!Number.isSafeInteger(amountFen) || amountFen <= 0) throw new Error(`${name} 必须是正整数（单位：分）`);
    return [{ id: `minutes-${minutes}`, minutes, amountFen }];
  });
  const loginRequestsPerMinute = Number(process.env.COACH_LOGIN_REQUESTS_PER_MINUTE ?? 300);
  if (!Number.isSafeInteger(loginRequestsPerMinute) || loginRequestsPerMinute < 1 || loginRequestsPerMinute > 10_000) {
    throw new Error('COACH_LOGIN_REQUESTS_PER_MINUTE 必须是 1 至 10000 的整数');
  }
  let platformVerifiers: Record<string, string> | undefined;
  if (process.env.WECHAT_PLATFORM_VERIFIERS_JSON) {
    const parsed: unknown = JSON.parse(process.env.WECHAT_PLATFORM_VERIFIERS_JSON);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' ||
      !Object.entries(parsed).every(([serial, path]) => serial.length > 0 && typeof path === 'string' && path.length > 0)) {
      throw new Error('WECHAT_PLATFORM_VERIFIERS_JSON 必须是证书序列号到文件路径的映射');
    }
    platformVerifiers = parsed as Record<string, string>;
  }
  return {
    publicUrl,
    openAppId: process.env.WECHAT_OPEN_APP_ID ?? '',
    openAppSecret: process.env.WECHAT_OPEN_APP_SECRET ?? '',
    payAppId: process.env.WECHAT_PAY_APP_ID ?? '',
    merchantId: process.env.WECHAT_MCH_ID ?? '',
    merchantSerial: process.env.WECHAT_MCH_SERIAL ?? '',
    merchantPrivateKeyPath: process.env.WECHAT_MCH_PRIVATE_KEY_PATH ?? '',
    platformVerifierPath: process.env.WECHAT_PLATFORM_VERIFIER_PATH ?? '',
    platformVerifierSerial: process.env.WECHAT_PLATFORM_VERIFIER_SERIAL ?? '',
    platformVerifiers,
    plans,
    adminUser: process.env.COACH_ADMIN_USER ?? '',
    adminPasswordHash: process.env.COACH_ADMIN_PASSWORD_HASH ?? '',
    devAuth: process.env.COACH_DEV_AUTH === '1',
    emailAuthEnabled: emailEnabled === '1',
    salesPaused: salesPaused === '1',
    trustProxyHeaders: process.env.COACH_TRUST_PROXY_HEADERS === '1',
    loginRequestsPerMinute,
    policyVersion,
    termsUrl: normalizePolicyUrl(process.env.COACH_TERMS_URL ?? '', 'COACH_TERMS_URL'),
    privacyUrl: normalizePolicyUrl(process.env.COACH_PRIVACY_URL ?? '', 'COACH_PRIVACY_URL'),
    refundUrl: normalizePolicyUrl(process.env.COACH_REFUND_URL ?? '', 'COACH_REFUND_URL'),
    llmBaseUrl: process.env.COACH_LLM_BASE_URL ?? '',
    llmModel: process.env.COACH_LLM_MODEL ?? '',
    visionModel: process.env.COACH_VISION_MODEL ?? '',
    llmKey: process.env.COACH_LLM_KEY ?? '',
    xfyunAppId: process.env.COACH_XFYUN_APP_ID ?? '',
    xfyunAccessKeyId: process.env.COACH_XFYUN_ACCESS_KEY_ID ?? '',
    xfyunAccessKeySecret: process.env.COACH_XFYUN_ACCESS_KEY_SECRET ?? '',
    providerConfigKey: process.env.COACH_PROVIDER_CONFIG_KEY ?? '',
  };
}

export function validateServerConfig(config: ServerConfig): void {
  providerEncryptionKey(config.providerConfigKey);
  if (payConfigured(config) && !loginConfigured(config) && config.emailAuthEnabled === false) throw new Error('启用微信支付前必须先开启用户登录');
  if (payConfigured(config) && config.plans.length === 0) throw new Error('启用微信支付前必须设置至少一个套餐价格');
  const adminUser = config.adminUser ?? '';
  const adminHash = config.adminPasswordHash ?? '';
  if ((adminUser || adminHash || loginConfigured(config) || config.emailAuthEnabled === true) &&
    (!adminUser.trim() || adminUser !== adminUser.trim() || adminUser.length > 80 || !isPasswordHash(adminHash))) {
    throw new Error('COACH_ADMIN_USER 或 COACH_ADMIN_PASSWORD_HASH 无效，请用脚本生成管理员密码哈希');
  }
}

if (require.main === module) {
  const config = fromEnvironment();
  validateServerConfig(config);
  const host = process.env.COACH_SERVER_HOST ?? '127.0.0.1';
  if (config.devAuth && (!['127.0.0.1', 'localhost', '::1'].includes(host) ||
    (config.publicUrl && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.publicUrl).hostname)) ||
    loginConfigured(config) || payConfigured(config))) {
    throw new Error('本地测试模式仅允许回环地址，且不能与真实微信配置同时启用');
  }
  const needsPersistentDb = config.emailAuthEnabled !== false || loginConfigured(config) || payConfigured(config) || config.devAuth;
  const configuredDbPath = process.env.COACH_SERVER_DB ?? (needsPersistentDb ? '' : ':memory:');
  if (!configuredDbPath || (needsPersistentDb && configuredDbPath === ':memory:')) throw new Error('启用账户服务前必须配置持久化的 COACH_SERVER_DB');
  const dbPath = configuredDbPath === ':memory:' ? configuredDbPath : resolve(configuredDbPath);
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const store = new BillingStore(dbPath);
  store.bindEnvironment(Boolean(config.devAuth));
  if (!config.devAuth) store.bindDeploymentIdentity(config.openAppId,
    payConfigured(config) ? config.payAppId : '', payConfigured(config) ? config.merchantId : '');
  const { server, reconcile, closeProviders, stopReconciliation, drainRequests } = createBillingServer(store, config);
  const port = Number(process.env.COACH_SERVER_PORT ?? 8787);
  server.listen(port, host, () => console.log(`Billing server listening on ${host}:${port}`));
  const timer = setInterval(() => void reconcile().catch((error) => console.error('Payment reconciliation failed:', error)), 60_000);
  const leaseTimer = setInterval(() => store.settleExpiredLeases(), 15_000);
  void reconcile().catch((error) => console.error('Payment reconciliation failed:', error));
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    clearInterval(leaseTimer);
    closeProviders();
    const httpClosed = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    void Promise.all([httpClosed, stopReconciliation()]).then(drainRequests).then(() => {
      store.close();
      process.exit(0);
    }).catch((error) => {
      console.error('Billing server shutdown failed:', error);
      process.exit(1);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
